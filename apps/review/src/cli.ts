// Verifies the synthetic example, or a patch against a local clone. Prints a preview. Posts nothing.
//   node apps/review/src/cli.ts example
//   node apps/review/src/cli.ts verify --repo <clone> --base <sha> --repository-id <n> --name <owner/name>
//     --patch <file> --task <task.json> --oracle <dir> --author <id> --verifier <id> --out <dir>
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { canonicalize } from "@generatedart/contracts";
import { localExecutor } from "./execute.ts";
import { disposePatch } from "./gate.ts";
import { renderPacket } from "./render.ts";
import { importDirectory } from "./trees.ts";
import { verifyPatch } from "./verify.ts";

const { values: v, positionals } = parseArgs({
  allowPositionals: true,
  options: Object.fromEntries(
    [
      "repo",
      "base",
      "repository-id",
      "name",
      "patch",
      "task",
      "oracle",
      "author",
      "verifier",
      "out",
    ].map((name) => [name, { type: "string" as const }]),
  ),
});
const need = (name: string): string => {
  const value = v[name];
  if (typeof value !== "string") throw new Error(`--${name} is required`);
  return value;
};

const scratch = mkdtempSync(join(tmpdir(), "gart-review-cli-"));
try {
  const example = positionals[0] === "example";
  if (!example && positionals[0] !== "verify") throw new Error("use example or verify");
  const fixture = fileURLToPath(new URL("../fixtures/tasks/pick-index", import.meta.url));
  const repository = example ? join(scratch, "repo") : need("repo");
  const revision = example ? importDirectory(join(fixture, "base"), repository) : need("base");
  const patch = readFileSync(example ? join(fixture, "fix.patch") : need("patch"));
  const { packet, receipt } = await verifyPatch({
    repository,
    subject: {
      repositoryId: example ? 1 : Number(need("repository-id")),
      repository: example ? "synthetic/pick-index" : need("name"),
      revision,
    },
    patch,
    task: JSON.parse(readFileSync(example ? join(fixture, "task.json") : need("task"), "utf8")),
    oracleDirectory: example ? join(fixture, "oracle") : need("oracle"),
    author: example ? "writer-1" : need("author"),
    verifier: example ? "verifier-1" : need("verifier"),
    executor: localExecutor,
    // This command has no isolated runner, so it can only make synthetic evidence.
    evidenceClass: "synthetic",
    project: example ? "synthetic" : "model",
    now: () => new Date(),
  });
  const gate = disposePatch({
    packet,
    receipt,
    currentPatch: patch,
    currentBase: revision,
    decisions: [],
    contributors: [],
    now: new Date(),
  });
  console.log(renderPacket(packet, gate));
  if (typeof v["out"] === "string") {
    writeFileSync(join(v["out"], "packet.json"), canonicalize(packet));
    writeFileSync(join(v["out"], "receipt.jsonl"), `${canonicalize(receipt)}\n`);
  }
  process.exitCode = receipt.outcome === "pass" ? 0 : 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
