#!/usr/bin/env node
/**
 * Runs the independent suite against the pinned website contracts, offline. Usage:
 *   unshare -rn node bench/contracts/foundry/run.mjs --product <git archive> --tools <dir> [--write]
 * Add --mutants to seed one defect at a time and require the suite to catch every one.
 * With --against product the same defects are put to the product's own tests, which shows what those
 * tests cover. Survivors are the finding there, so they do not fail the command.
 * Refuses unpinned tools, changed sources and a reachable network. Without the tools the result is
 * "blocked", never a pass.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildVectors } from "../src/index.ts";

const { values } = parseArgs({
  options: {
    product: { type: "string" },
    tools: { type: "string" },
    against: { type: "string", default: "independent" },
    mutants: { type: "boolean", default: false },
    write: { type: "boolean", default: false },
  },
});
if (!values.product || !values.tools) throw new Error("--product and --tools are required");
if (!["independent", "product"].includes(values.against)) throw new Error("unknown --against");
const ownSuite = values.against === "independent";
const here = import.meta.dirname;
const pins = JSON.parse(fs.readFileSync(path.join(here, "pins.json"), "utf8"));
const testDirectory = ownSuite
  ? path.join(here, "test")
  : path.join(values.product, "contracts/test");
const digest = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const blocked = [];
const pinned = (label, file, expected) => {
  if (!fs.existsSync(file)) blocked.push(`${label} is missing`);
  else if (digest(file) !== expected) blocked.push(`${label} does not match its pin`);
};
for (const [name, sha] of Object.entries(pins.tools))
  pinned(name, path.join(values.tools, name), sha);
for (const [name, sha] of Object.entries(pins.sources))
  pinned(name, path.join(values.product, name), sha);
/** One digest over every path and file below a directory. */
const treeDigest = (root) => {
  const files = fs
    .readdirSync(root, { recursive: true })
    .filter((f) => fs.statSync(path.join(root, f)).isFile())
    .sort();
  const lines = files.map((f) => `${digest(path.join(root, f))}  ${f}\n`);
  return createHash("sha256").update(lines.join("")).digest("hex");
};
// Only this directory is copied into the project.
const forgeStd = path.join(values.tools, "forge-std/src");
if (!fs.existsSync(forgeStd)) blocked.push("forge-std is missing");
else if (treeDigest(forgeStd) !== pins.forgeStdSrc) {
  blocked.push("forge-std does not match its pin");
}
if (
  Object.values(os.networkInterfaces())
    .flat()
    .some((i) => i && !i.internal)
) {
  blocked.push("a network interface is up; run under `unshare -rn`");
}
if (blocked.length > 0) {
  console.error(`blocked: ${blocked.join("; ")}`);
  process.exit(2);
}

/** [file, original text, defect]. The original must occur exactly once. */
const MUTANTS = [
  [
    "GenArtProject",
    "abi.encode(_bundleCID, _artist, block.number)",
    "abi.encode(_bundleCID, _artist)",
  ],
  [
    "GenArtProject",
    "tokenId, msg.sender, block.prevrandao",
    "tokenId, msg.sender, block.timestamp",
  ],
  ["GenArtProject", "totalMinted >= editionSize", "totalMinted > editionSize"],
  ["GenArtProject", "msg.value != pricePerMint", "msg.value < pricePerMint"],
  ["GenArtProject", "mint() external payable nonReentrant", "mint() external payable"],
  ["GenArtProject", "if (ownerOf[tokenId] != msg.sender) revert NotOwner();", ""],
  ["GenArtProject", "if (from != msg.sender) revert NotOwner();", ""],
  ["GenArtProject", "if (to == address(0)) revert InvalidRecipient();", ""],
  ["GenArtProject", "balanceOf[from] -= 1;", ""],
  ["GenArtProject", "if (msg.sender != artist) revert NotArtist();", ""],
  ["GenArtProject", "if (bytes(metadataCID).length != 0) revert AlreadyFinalized();", ""],
  ["GenArtProject", "emit Transfer(address(0), msg.sender, tokenId);", ""],
  ["RoyaltySplitter", "ARTIST_BPS   = 8500", "ARTIST_BPS   = 8501"],
  [
    "RoyaltySplitter",
    "bal - toArtist - (galleryAddr == address(0) ? 0 : toGallery)",
    "(bal * PLATFORM_BPS) / DENOM",
  ],
  ["RoyaltySplitter", "if (bal == 0) revert NothingToRelease();", ""],
  ["RoyaltySplitter", "if (msg.sender != governor) revert NotGovernor();", ""],
  ["GenArtFactory", ") external onlySteward returns", ") external returns"],
];

async function suite(mutant) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "ga-foundry-"));
  try {
    fs.cpSync(path.join(values.product, "contracts/src"), path.join(work, "src"), {
      recursive: true,
    });
    fs.cpSync(testDirectory, path.join(work, "test"), { recursive: true });
    fs.cpSync(forgeStd, path.join(work, "lib/forge-std/src"), { recursive: true });
    fs.copyFileSync(path.join(here, "foundry.toml"), path.join(work, "foundry.toml"));
    fs.writeFileSync(path.join(work, "remappings.txt"), "forge-std/=lib/forge-std/src/\n");
    fs.writeFileSync(path.join(work, "vectors.json"), JSON.stringify(buildVectors()));
    if (mutant) {
      const [file, from, to] = mutant;
      const target = path.join(work, `src/${file}.sol`);
      const parts = fs.readFileSync(target, "utf8").split(from);
      if (parts.length !== 2) throw new Error(`mutation target is not unique: ${from}`);
      fs.writeFileSync(target, parts.join(to));
    }
    // A clean environment: no RPC URL, key or Foundry override can leak in.
    const env = { PATH: "/usr/bin:/bin", HOME: work };
    if (mutant) Object.assign(env, { FOUNDRY_FUZZ_RUNS: "100", FOUNDRY_INVARIANT_RUNS: "16" });
    const args = [
      "test",
      "--offline",
      "--use",
      path.resolve(values.tools, "solc-0.8.24"),
      "--json",
    ];
    const child = spawn(path.resolve(values.tools, "forge"), args, { cwd: work, env });
    const text = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"]) {
      child[name].setEncoding("utf8").on("data", (chunk) => (text[name] += chunk));
    }
    const status = await new Promise((resolve) => child.on("close", resolve));
    let report;
    try {
      report = JSON.parse(text.stdout);
    } catch {
      throw new Error(`forge produced no report:\n${text.stdout}\n${text.stderr}`);
    }
    const tests = Object.entries(report)
      .flatMap(([id, s]) =>
        Object.entries(s.test_results).map(([test, r]) => ({
          suite: id.split(":")[1],
          test,
          status: r.status,
          runs: r.kind.Fuzz?.runs ?? r.kind.Invariant?.runs ?? null,
          reason: r.reason ?? null,
        })),
      )
      .sort((a, b) => (a.suite + a.test < b.suite + b.test ? -1 : 1));
    return { status, tests, vectorsSha256: digest(path.join(work, "vectors.json")) };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const save = (name, value) => {
  if (!values.write) return;
  const file = path.join(here, "../fixtures/evidence", name);
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};
const context = {
  version: 1,
  against: values.against,
  product: { repository: "GeneratedArt/website", revision: pins.revision },
  pins,
  suite: Object.fromEntries(
    fs
      .readdirSync(testDirectory)
      .sort()
      .map((f) => [f, digest(path.join(testDirectory, f))]),
  ),
  configuration: "via_ir forced; the product's committed settings do not compile",
  network: "no external interface",
  runner: "session container, not the issue #17 runner",
};

if (values.mutants) {
  const results = [];
  const pending = [...MUTANTS.entries()];
  const worker = async () => {
    for (let next = pending.shift(); next; next = pending.shift()) {
      const [i, mutant] = next;
      const { tests } = await suite(mutant);
      const caughtBy = tests
        .filter((t) => t.status !== "Success")
        .map((t) => `${t.suite}.${t.test}`);
      results[i] = {
        file: mutant[0],
        original: mutant[1],
        defect: mutant[2] || "(removed)",
        caughtBy,
      };
      console.log(`${caughtBy.length > 0 ? "caught  " : "SURVIVED"} ${mutant[0]}: ${mutant[1]}`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, os.availableParallelism()) }, worker));
  const passed = results.every((r) => r.caughtBy.length > 0);
  save(ownSuite ? "mutants.json" : "mutants-product-tests.json", {
    schema: "generatedart.foundry-mutation-receipt",
    ...context,
    outcome: passed ? "all_caught" : "survivors",
    results,
  });
  process.exitCode = passed || !ownSuite ? 0 : 1;
} else {
  const { status, tests, vectorsSha256 } = await suite(null);
  const passed = status === 0 && tests.length > 0 && tests.every((t) => t.status === "Success");
  for (const t of tests)
    console.log(`${t.status.padEnd(8)} ${t.suite} ${t.test} ${t.reason ?? ""}`);
  save(ownSuite ? "foundry.json" : "foundry-product-tests.json", {
    schema: "generatedart.foundry-receipt",
    ...context,
    vectorsSha256,
    outcome: passed ? "pass" : "fail",
    tests,
  });
  process.exitCode = passed ? 0 : 1;
}
