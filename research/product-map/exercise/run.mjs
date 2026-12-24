#!/usr/bin/env node
/**
 * Exercises the pinned website source offline and writes receipts. Usage:
 *   env -i PATH="$PATH" unshare -rn node research/product-map/exercise/run.mjs \
 *     --product <git archive of the pinned revision> --deps <dir with node_modules> --tools <dir with forge, solc, actionlint, forge-std> \
 *     --out research/product-map/evidence
 * The product directory must be a disposable export, never a working checkout.
 */
/* global Request, Response, URLSearchParams */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { d1, kv, queue, withFetch } from "./shims.mjs";

const REVISION = "363e142fb9f636478761e80d94e6dfe752e98159";
const TREE = "05915181a021d54df186521711f0f3b9e168225a";
const arg = (n) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) throw new Error(`missing --${n}`);
  return path.resolve(process.argv[i + 1]);
};
// Product code runs in this process and its children, and both can read the environment this process
// started with. Deleting variables here would not remove them from there, so it has to start empty.
const inherited = fs.readFileSync("/proc/self/environ", "latin1").split("\0").filter(Boolean);
if (inherited.some((entry) => !entry.startsWith("PATH=")))
  throw new Error('the environment is not empty; run under `env -i PATH="$PATH" unshare -rn`');
const product = arg("product"),
  deps = arg("deps"),
  tools = arg("tools"),
  out = arg("out");
if (fs.existsSync(path.join(product, ".git")))
  throw new Error("refusing to run inside a git checkout; use git archive");
/** Git tree SHA of a directory, to prove that the export is the pinned revision and nothing else. */
function treeSha(dir) {
  const object = (type, body) =>
    createHash("sha1").update(`${type} ${body.length}\0`).update(body).digest();
  const entries = fs.readdirSync(dir, { withFileTypes: true }).map((e) => {
    const file = path.join(dir, e.name);
    if (e.isDirectory())
      return { sort: `${e.name}/`, mode: "40000", name: e.name, sha: treeSha(file) };
    if (!e.isFile()) throw new Error(`unexpected file type: ${e.name}`);
    const mode = fs.statSync(file).mode & 0o100 ? "100755" : "100644";
    return { sort: e.name, mode, name: e.name, sha: object("blob", fs.readFileSync(file)) };
  });
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.sort), Buffer.from(b.sort)));
  return object(
    "tree",
    Buffer.concat(entries.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), e.sha])),
  );
}
if (treeSha(product).toString("hex") !== TREE)
  throw new Error("--product is not an exact export of the pinned revision");
if (hasRoute()) throw new Error("a network interface is up; run under `unshare -rn`");
const only = process.argv.includes("--only")
  ? process.argv[process.argv.indexOf("--only") + 1]
  : null;
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ga-exercise-"));
process.env.HOME = work;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const read = (p) => fs.readFileSync(path.join(product, p), "utf8");
const migration = read("workers/api/migrations/0001_init.sql");
const require = createRequire(path.join(deps, "noop.js"));
const esbuild = require("esbuild");
const viem = require("viem");
const depVersion = (d) =>
  JSON.parse(fs.readFileSync(path.join(deps, "node_modules", d, "package.json"), "utf8")).version;

async function load(entry) {
  const outfile = path.join(work, entry.replaceAll("/", "_") + ".mjs");
  await esbuild.build({
    entryPoints: [path.join(product, entry)],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    nodePaths: [path.join(deps, "node_modules")],
    logLevel: "silent",
    banner: {
      js: "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);",
    },
  });
  return (await import(pathToFileURL(outfile).href)).default;
}

function receipt(name, sources, body) {
  if (only && only !== name) return;
  fs.mkdirSync(out, { recursive: true });
  const r = {
    schema: "generatedart.exercise-receipt/v0-proposed",
    exercise: name,
    product: { repository: "GeneratedArt/website", revision: REVISION },
    sources: sources.map((p) => ({ path: p, sha256: sha(fs.readFileSync(path.join(product, p))) })),
    environment: {
      node: process.version,
      networkNamespaceIsolated: !hasRoute(),
      runner: "session container, not the issue #17 runner",
    },
    ...body,
  };
  fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify(r, null, 2) + "\n");
  console.log(`${name}: ${body.observations.length} observations`);
}
function hasRoute() {
  return Object.values(os.networkInterfaces())
    .flat()
    .some((i) => i && !i.internal);
}
const wants = (n) => !only || only === n;
const quiet = async (fn) => {
  const keep = [console.log, console.error];
  console.log = console.error = () => {};
  try {
    return await fn();
  } finally {
    [console.log, console.error] = keep;
  }
};

// ------------------------------------------------------------------ contracts
if (wants("contracts-build")) {
  const solc = path.join(tools, "solc-0.8.24"),
    forge = path.join(tools, "forge");
  const dir = path.join(work, "contracts");
  fs.cpSync(path.join(product, "contracts"), dir, { recursive: true });
  fs.rmSync(path.join(dir, "lib"), { recursive: true, force: true });
  fs.cpSync(path.join(tools, "forge-std"), path.join(dir, "lib/forge-std"), { recursive: true });
  const obs = [];
  for (const f of ["GenArtFactory", "GenArtProject", "RoyaltySplitter"])
    for (const [label, flags] of [
      ["committed-optimizer-200", ["--optimize", "--optimize-runs", "200"]],
      ["via-ir-override", ["--optimize", "--optimize-runs", "200", "--via-ir"]],
    ]) {
      const r = spawnSync(solc, [...flags, "--bin", `src/${f}.sol`], {
        cwd: dir,
        encoding: "utf8",
      });
      obs.push({
        check: `solc ${f} ${label}`,
        exitCode: r.status,
        stackTooDeep: /Stack too deep/.test(r.stderr),
      });
    }
  const run = (extra) => {
    const r = spawnSync(forge, ["test", "--offline", "--use", solc, "--json", ...extra], {
      cwd: dir,
      encoding: "utf8",
    });
    let tests = [];
    try {
      for (const [suite, s] of Object.entries(JSON.parse(r.stdout)))
        for (const [t, v] of Object.entries(s.test_results))
          tests.push({ suite, test: t, status: v.status });
    } catch {
      /* compile failure prints no JSON */
    }
    tests.sort((a, b) => (a.suite + a.test < b.suite + b.test ? -1 : 1));
    return { exitCode: r.status, tests, stackTooDeep: /Stack too deep/.test(r.stderr + r.stdout) };
  };
  obs.push({ check: "forge test with committed foundry.toml", ...run([]) });
  obs.push({
    check: "forge test with --via-ir override (not the committed configuration)",
    ...run(["--via-ir"]),
  });
  receipt(
    "contracts-build",
    [
      "contracts/foundry.toml",
      "contracts/src/GenArtFactory.sol",
      "contracts/src/GenArtProject.sol",
      "contracts/src/RoyaltySplitter.sol",
      "contracts/test/GenArtProject.t.sol",
      "contracts/test/Reentrancy.t.sol",
    ],
    {
      tools: {
        forge: {
          version: execFileSync(forge, ["--version"], { encoding: "utf8" }).split("\n")[0],
          sha256: sha(fs.readFileSync(forge)),
        },
        solc: { version: "0.8.24+commit.e11b9ed9", sha256: sha(fs.readFileSync(solc)) },
        forgeStd: "v1.9.6 (3b20d60d14b343ee4f908cb8079495c07f5e8981)",
      },
      observations: obs,
    },
  );
}

// ------------------------------------------------------------------ template and release scripts
if (wants("release-template")) {
  const dir = path.join(work, "template");
  fs.cpSync(path.join(product, "templates/art-template"), dir, { recursive: true });
  const validate = () => {
    const r = spawnSync("node", [".github/scripts/validate-static.mjs"], {
      cwd: dir,
      encoding: "utf8",
    });
    return {
      exitCode: r.status,
      message: (r.stderr || r.stdout)
        .trim()
        .split("\n")
        .pop()
        .replaceAll(dir, "<template>")
        .replace(/zip \d+B/, "zip <size>"),
    };
  };
  const obs = [{ check: "validate-static on the unmodified template", ...validate() }];
  for (const f of ["src/ga-sdk.js", "src/sketch.js"]) {
    const p = path.join(dir, f);
    fs.writeFileSync(p, fs.readFileSync(p, "utf8").replaceAll("Math.random", "Math_random"));
  }
  obs.push({
    check: "validate-static after neutralising Math.random text in ga-sdk.js and sketch.js",
    ...validate(),
  });
  const idx = path.join(dir, "index.html");
  fs.writeFileSync(idx, fs.readFileSync(idx, "utf8").replace(/<!--[\s\S]*?-->/g, ""));
  obs.push({
    check: "validate-static after also removing the HTML comment that quotes a remote script tag",
    ...validate(),
  });
  fs.rmSync(path.join(dir, "vendor/README.md"));
  obs.push({
    check: "validate-static after also removing vendor/README.md",
    ...validate(),
    indexHtmlReferences: "./vendor/p5.min.js",
    vendorFiles: fs.existsSync(path.join(dir, "vendor"))
      ? fs.readdirSync(path.join(dir, "vendor"))
      : [],
  });
  for (const wf of ["release.yml", "validate-bundle.yml"]) {
    const r = spawnSync(
      path.join(tools, "actionlint"),
      [
        "-shellcheck=",
        "-no-color",
        "-oneline",
        path.join(product, "templates/art-template/.github/workflows", wf),
      ],
      { encoding: "utf8" },
    );
    obs.push({
      check: `actionlint ${wf}`,
      exitCode: r.status,
      errors: r.stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => l.replace(/^.*release\.yml:/, "release.yml:")),
    });
  }
  receipt(
    "release-template",
    [
      "templates/art-template/.github/workflows/release.yml",
      "templates/art-template/.github/workflows/validate-bundle.yml",
      "templates/art-template/.github/scripts/validate-static.mjs",
      "templates/art-template/validate.config.json",
      "templates/art-template/src/ga-sdk.js",
    ],
    { observations: obs },
  );
}

// ------------------------------------------------------------------ pin script
// The fetch, token and archive are made up, so this receipt is synthetic.
if (wants("release-pin")) {
  const obs = [];
  const preload = path.join(work, "stub.mjs"),
    log = path.join(work, "pin.json"),
    ghOut = path.join(work, "gh_out");
  fs.writeFileSync(
    preload,
    `import fs from "node:fs";globalThis.fetch=async(u,i)=>{const parts=[...i.body.entries()].map(([k,v])=>typeof v==="string"?{k,v}:{k,file:v.name,size:v.size});fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({url:String(u),parts})+"\\n");return Response.json({IpfsHash:"SYNTHETICCID"})};`,
  );
  const zip = path.join(work, "bundle-v1.0.0.zip");
  fs.writeFileSync(zip, "synthetic archive bytes");
  fs.writeFileSync(ghOut, "");
  const pin = spawnSync(
    "node",
    [
      "--import",
      pathToFileURL(preload).href,
      path.join(product, "templates/art-template/.github/scripts/pin.mjs"),
      zip,
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        PINATA_JWT: "synthetic",
        WEB3_STORAGE_TOKEN: "synthetic",
        GITHUB_OUTPUT: ghOut,
        GITHUB_REPOSITORY: "example/art-synthetic",
        GITHUB_SHA: "0".repeat(40),
      },
    },
  );
  const sent = fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  obs.push({
    check: "pin.mjs with stubbed fetch",
    exitCode: pin.status,
    requestUrls: sent.map((r) => r.url),
    fileParts: sent
      .flatMap((r) => r.parts)
      .filter((p) => p.file)
      .map((p) => p.file),
    githubOutput: fs.readFileSync(ghOut, "utf8").trim().split("\n"),
  });
  receipt("release-pin", ["templates/art-template/.github/scripts/pin.mjs"], { observations: obs });
}

// ------------------------------------------------------------------ renderer
if (wants("renderer")) {
  const w = await load("workers/renderer/src/index.ts");
  const env = { ENVIRONMENT: "test", IPFS_GATEWAY: "https://gateway.invalid" };
  const hash = "0x" + "ab".repeat(32);
  const html = read("templates/art-template/index.html");
  const dirGateway = (req) =>
    req.url.endsWith("/index.html") ? new Response(html) : new Response("", { status: 404 });
  const zipGateway = () => new Response("no link named index.html", { status: 404 });
  const call = (g, q) =>
    withFetch(g, () => w.fetch(new Request(`https://renderer.invalid/render?${q}`), env));
  const ok = await call(dirGateway, `cid=bafySyntheticDirectory&hash=${hash}`);
  const body = await ok.result.text();
  const zip = await call(zipGateway, `cid=bafySyntheticZipFile&hash=${hash}`);
  const refs = [...html.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<script src="([^"]+)"/g)].map(
    (m) => m[1],
  );
  const resolved = refs.map((r) => new URL(r, `https://renderer.invalid/render?cid=x`).pathname);
  const asset = [];
  for (const p of resolved)
    asset.push({
      path: p,
      status: (
        await withFetch(dirGateway, () => w.fetch(new Request(`https://renderer.invalid${p}`), env))
      ).result.status,
    });
  const previewHash = await call(dirGateway, "cid=bafySyntheticDirectory&hash=0xpreview");
  // Which preview signal does a template bundle emit once its own SDK has loaded?
  const messages = [],
    events = [];
  const win = {
    location: { search: `?hash=${hash}` },
    addEventListener() {},
    dispatchEvent: (e) => events.push(e.type),
  };
  win.window = win.self = win;
  win.parent = { postMessage: (m) => messages.push(m.type) };
  Object.assign(win, {
    URLSearchParams,
    CustomEvent: class {
      constructor(t) {
        this.type = t;
      }
    },
    Number,
    Math,
    parseInt,
  });
  const ctx = vm.createContext(win);
  vm.runInContext(body.match(/<script>\n([\s\S]*?)<\/script>/)[1], ctx);
  const injected = Array.from({ length: 4 }, () => vm.runInContext("$ga.rand()", ctx));
  vm.runInContext("$ga.preview()", ctx);
  const afterInjected = { messages: [...messages], events: [...events] };
  messages.length = 0;
  vm.runInContext(read("templates/art-template/src/ga-sdk.js"), ctx);
  const bundled = Array.from({ length: 4 }, () => vm.runInContext("$ga.rand()", ctx));
  vm.runInContext("$ga.preview()", ctx);
  receipt(
    "renderer",
    [
      "workers/renderer/src/index.ts",
      "templates/art-template/index.html",
      "templates/art-template/src/ga-sdk.js",
      "app/src/pages/mint/[slug].astro",
    ],
    {
      observations: [
        {
          check: "directory CID render",
          status: ok.result.status,
          upstream: ok.calls.map((c) => new URL(c.url).pathname),
        },
        {
          check: "ZIP file CID render",
          status: zip.result.status,
          upstream: zip.calls.map((c) => new URL(c.url).pathname),
        },
        {
          check: "HTML has a <base> element pointing at the bundle",
          present: /<base\b/i.test(body),
        },
        {
          check: "CSP base-uri",
          value: ok.result.headers.get("content-security-policy").match(/base-uri [^;]+/)[0],
        },
        { check: "relative template assets requested from the renderer origin", assets: asset },
        { check: "mint page placeholder hash=0xpreview", status: previewHash.result.status },
        { check: "injected $ga.preview()", ...afterInjected },
        {
          check: "template ga-sdk.js replaces window.$ga; its preview()",
          messages: [...messages],
          events: [...events],
        },
        {
          check: "injected and bundled PRNG agree for four draws",
          equal: JSON.stringify(injected) === JSON.stringify(bundled),
        },
      ],
    },
  );
}

// ------------------------------------------------------------------ indexer
const FACTORY = "0x00000000000000000000000000000000000fac70",
  PROJECT = "0x0000000000000000000000000000000000c0de01";
const A = "0x00000000000000000000000000000000000000a1",
  B = "0x00000000000000000000000000000000000000b2",
  ZERO = viem.zeroAddress;
const PC = viem.parseAbiItem(
  "event ProjectCreated(address indexed project, string slug, address indexed artist)",
);
const TR = viem.parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
);
const h32 = (n) => viem.pad(viem.toHex(n), { size: 32 });
function seedProject(db, status = "approved") {
  db.raw.exec(`INSERT INTO users(id,wallet_address,role,created_at) VALUES('u1','${A}','artist',0);
    INSERT INTO projects(id,artist_id,slug,title,github_repo,edition_size,price_wei,status,created_at,bundle_cid,release_tag)
    VALUES('p1','u1','synthetic','Synthetic','example/art-synthetic',10,'1000','${status}',0,'bafySyntheticOriginal','v1.0.0');`);
}
if (wants("indexer")) {
  const w = await load("workers/indexer/src/index.ts");
  const mkLog = (block, index, address, topics, data = "0x", fork = 0) => ({
    address,
    topics,
    data,
    blockNumber: viem.toHex(block),
    blockHash: h32(block + fork * 1_000_000),
    transactionHash: h32(block * 1000 + index + fork * 5_000_000),
    transactionIndex: "0x0",
    logIndex: viem.toHex(index),
    removed: false,
  });
  const created = mkLog(
    100,
    0,
    FACTORY,
    viem.encodeEventTopics({
      abi: [PC],
      eventName: "ProjectCreated",
      args: { project: PROJECT, artist: A },
    }),
    viem.encodeAbiParameters([{ type: "string" }], ["synthetic"]),
  );
  const xfer = (block, index, from, to, id, fork) =>
    mkLog(
      block,
      index,
      PROJECT,
      [viem.toEventSelector(TR), viem.pad(from), viem.pad(to), h32(id)],
      "0x",
      fork,
    );
  const chain = (state) => async (req) => {
    const one = (m) => {
      const ok = (result) => ({ jsonrpc: "2.0", id: m.id, result });
      if (m.method === "eth_blockNumber") return ok(viem.toHex(state.head));
      if (m.method === "eth_call")
        return state.failReads
          ? { jsonrpc: "2.0", id: m.id, error: { code: 3, message: "execution reverted" } }
          : ok("0x" + "cd".repeat(32));
      if (m.method === "eth_getLogs") {
        const f = m.params[0],
          lo = Number(f.fromBlock),
          hi = Number(f.toBlock);
        if (state.failFrom !== undefined && lo >= state.failFrom)
          return {
            jsonrpc: "2.0",
            id: m.id,
            error: { code: 3, message: "synthetic range failure" },
          };
        return ok(
          state.logs.filter(
            (l) =>
              l.address === f.address.toLowerCase() &&
              l.topics[0] === f.topics[0] &&
              Number(l.blockNumber) >= lo &&
              Number(l.blockNumber) <= hi,
          ),
        );
      }
      return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: m.method } };
    };
    const b = await req.json();
    return Response.json(Array.isArray(b) ? b.map(one) : one(b));
  };
  const fresh = (extra = {}) => {
    const DB = d1(migration);
    seedProject(DB);
    return {
      DB,
      INDEXER_STATE: kv(),
      ENVIRONMENT: "test",
      CHAIN_ID: "8453",
      ETH_RPC_URL: "https://rpc.invalid",
      FACTORY_ADDRESS: FACTORY,
      ...extra,
    };
  };
  const backfill = (env, st, from, to) =>
    quiet(() =>
      withFetch(chain(st), () =>
        w.fetch(new Request(`https://indexer.invalid/backfill?from=${from}&to=${to}`), env),
      ),
    );
  const cron = async (env, st) => {
    let p;
    await quiet(() =>
      withFetch(chain(st), async () => {
        await w.scheduled({}, env, {
          waitUntil: (x) => {
            p = x;
          },
        });
        await p.catch((e) => {
          env.lastError = e.shortMessage ?? e.message;
        });
      }),
    );
  };
  const snap = (env) => ({
    minted_count: env.DB.raw.prepare("SELECT minted_count c FROM projects").get().c,
    editionRows: env.DB.raw.prepare("SELECT COUNT(*) c FROM editions").get().c,
    editions: env.DB.raw
      .prepare("SELECT token_id, owner_address, token_hash FROM editions ORDER BY token_id")
      .all()
      .map((r) => ({ ...r })),
    watermark: env.INDEXER_STATE.map.get(`last_block:${FACTORY}`) ?? null,
  });
  const logs = [created, xfer(101, 0, ZERO, A, 0), xfer(102, 0, ZERO, A, 1), xfer(103, 0, A, B, 0)];
  const obs = [];
  let env = fresh();
  const st = { head: 110, logs };
  await backfill(env, st, 90, 110);
  obs.push({ check: "clean backfill of 2 mints and 1 transfer", ...snap(env) });
  await backfill(env, st, 90, 110);
  obs.push({ check: "same range replayed once", ...snap(env) });
  await backfill(env, st, 102, 110);
  obs.push({ check: "overlapping range 102..110 replayed", ...snap(env) });
  env = fresh();
  await backfill(env, { ...st, failReads: true }, 90, 110);
  obs.push({ check: "tokenHashes read fails", ...snap(env) });
  env = fresh();
  await backfill(env, st, 90, 110);
  await backfill(env, { ...st, failReads: true }, 90, 110);
  obs.push({ check: "replay with failing reads overwrites a good token hash", ...snap(env) });
  env = fresh();
  await backfill(env, { head: 104, logs }, 90, 104);
  const forked = [created, xfer(101, 0, ZERO, A, 0), xfer(102, 0, ZERO, B, 1, 1)];
  await cron(env, { head: 106, logs: forked });
  obs.push({
    check:
      "two-block reorg removes the transfer of token 0 and re-mints token 1 to B; next cron tick",
    canonicalOwners: { 0: A, 1: B },
    ...snap(env),
  });
  env = fresh();
  env.INDEXER_STATE.map.set(`last_block:${FACTORY}`, "99");
  await cron(env, { head: 5000, logs, failFrom: 2100 });
  const mid = snap(env);
  await cron(env, { head: 5000, logs });
  obs.push({
    check: "second 2000-block chunk fails, then the next tick succeeds",
    afterFailure: mid,
    ...snap(env),
  });
  env = fresh();
  await cron(env, { head: 5000, logs });
  obs.push({ check: "cold start (no watermark) scans head-1000 only", ...snap(env) });
  env = fresh({ CHAIN_ID: "84532" });
  await backfill(env, st, 90, 110);
  obs.push({
    check: "CHAIN_ID=84532 with the same factory address",
    watermarkKeys: [...env.INDEXER_STATE.map.keys()],
    editionIds: env.DB.raw
      .prepare("SELECT id FROM editions ORDER BY id")
      .all()
      .map((r) => r.id),
  });
  receipt(
    "indexer",
    [
      "workers/indexer/src/index.ts",
      "workers/indexer/wrangler.toml",
      "workers/api/migrations/0001_init.sql",
    ],
    { dependencies: { viem: depVersion("viem") }, observations: obs },
  );
}

// ------------------------------------------------------------------ github bot
if (wants("github-bot")) {
  const w = await load("workers/github-bot/src/index.ts");
  const SECRET = "synthetic-secret";
  const mk = () => ({
    DB: d1(migration),
    PIN_QUEUE: queue(),
    ENVIRONMENT: "test",
    GITHUB_ORG: "GeneratedArt",
    API_BASE_URL: "https://api.invalid",
    GITHUB_WEBHOOK_SECRET: SECRET,
    INTERNAL_BOT_TOKEN: "synthetic",
  });
  const send = async (env, event, payload, { delivery = "d-1", badSig = false, respond } = {}) => {
    const raw = JSON.stringify(payload);
    const sig =
      "sha256=" +
      createHmac("sha256", badSig ? "wrong" : SECRET)
        .update(raw)
        .digest("hex");
    const r = await withFetch(respond ?? (async () => Response.json({ ok: true })), () =>
      w.fetch(
        new Request("https://bot.invalid/webhook", {
          method: "POST",
          body: raw,
          headers: {
            "x-hub-signature-256": sig,
            "x-github-event": event,
            "x-github-delivery": delivery,
          },
        }),
        env,
      ),
    );
    return {
      status: r.result.status,
      body: await r.result.json(),
      publishCalls: r.calls.filter((c) => c.url.includes("/publish")).length,
    };
  };
  const release = (over = {}) => ({
    action: "published",
    repository: {
      name: "art-synthetic",
      full_name: "GeneratedArt/art-synthetic",
      owner: { login: "GeneratedArt" },
    },
    release: {
      tag_name: "v1.0.0",
      body: "bundle_cid: bafySyntheticBundle\nmetadata_cid: bafySyntheticBundle",
    },
    ...over,
  });
  const env = mk(),
    obs = [];
  obs.push({
    check: "invalid signature",
    ...(await send(env, "release", release(), { badSig: true })),
  });
  obs.push({
    check: "release with no recorded review or validation",
    ...(await send(env, "release", release())),
  });
  obs.push({ check: "same delivery id again", ...(await send(env, "release", release())) });
  obs.push({
    check: "repository owner outside GITHUB_ORG",
    ...(await send(
      env,
      "release",
      release({
        repository: {
          name: "art-synthetic",
          full_name: "someone-else/art-synthetic",
          owner: { login: "someone-else" },
        },
      }),
      { delivery: "d-2" },
    )),
  });
  obs.push({
    check: "release body without bundle_cid",
    ...(await send(env, "release", release({ release: { tag_name: "v1.0.0", body: "" } }), {
      delivery: "d-3",
    })),
  });
  obs.push({
    check: "pull_request closed and merged",
    ...(await send(
      env,
      "pull_request",
      { action: "closed", pull_request: { merged: true }, repository: { name: "art-synthetic" } },
      { delivery: "d-4" },
    )),
  });
  const wf = {
    action: "completed",
    workflow_run: {
      name: "validate-bundle",
      conclusion: "failure",
      head_sha: "f".repeat(40),
      html_url: "https://example.invalid",
    },
    repository: { name: "art-synthetic" },
  };
  obs.push({
    check: "validate-bundle failure",
    ...(await send(env, "workflow_run", wf, { delivery: "d-5" })),
  });
  obs.push({
    check: "release after a recorded validation failure",
    ...(await send(env, "release", release(), { delivery: "d-6" })),
  });
  obs.push({
    check: "PIN_QUEUE messages sent by the bot across all cases",
    count: env.PIN_QUEUE.sent.length,
  });
  // The cases above stub the API with a constant 200. Here the real API answers the bot.
  const api = await load("workers/api/src/index.ts");
  for (const status of ["draft", "review", "archived", "approved", "live"]) {
    const apiEnv = { DB: d1(migration), PIN_QUEUE: queue(), INTERNAL_BOT_TOKEN: "synthetic" };
    for (const name of ["SESSIONS", "RATE_LIMIT"]) apiEnv[name] = kv();
    seedProject(apiEnv.DB, status);
    const answer = await send(env, "release", release(), {
      delivery: `d-${status}`,
      respond: (r) => quiet(() => api.fetch(r, apiEnv)),
    });
    obs.push({
      check: `release answered by the real API, project status ${status}`,
      publishCalls: answer.publishCalls,
      apiStatus: answer.body.status,
      enqueued: apiEnv.PIN_QUEUE.sent.length,
    });
  }
  const sources = [
    "workers/github-bot/src/index.ts",
    "workers/api/src/index.ts",
    "workers/api/src/routes/projects.ts",
    "workers/api/migrations/0001_init.sql",
  ];
  receipt("github-bot", sources, {
    dependencies: { hono: depVersion("hono") },
    observations: obs,
  });
}

// ------------------------------------------------------------------ api
if (wants("api")) {
  const w = await load("workers/api/src/index.ts");
  const mk = () => {
    const DB = d1(migration);
    return {
      DB,
      SESSIONS: kv(),
      RATE_LIMIT: kv(),
      RENDER_QUEUE: queue(),
      PIN_QUEUE: queue(),
      ENVIRONMENT: "test",
      SITE_ORIGIN: "https://site.invalid",
      GITHUB_ORG: "GeneratedArt",
      CHAIN_ID: "8453",
      INTERNAL_BOT_TOKEN: "synthetic",
    };
  };
  const req = (env, method, p, body, headers = {}) =>
    quiet(async () => {
      const r = await w.fetch(
        new Request(`https://api.invalid${p}`, {
          method,
          body: body && JSON.stringify(body),
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "192.0.2.1",
            ...headers,
          },
        }),
        env,
      );
      return { status: r.status, body: await r.json() };
    });
  const internal = { "X-Internal-Token": "synthetic" },
    session = { Authorization: "Bearer s1" };
  const obs = [];
  let env = mk();
  seedProject(env.DB);
  env.SESSIONS.map.set("session:s1", "u1");
  const pub = {
    bundle_cid: "bafySyntheticBundle",
    release_tag: "v1.0.0",
    metadata_cid: "bafySyntheticBundle",
  };
  const p1 = await req(env, "POST", "/projects/synthetic/publish", pub, internal),
    p2 = await req(env, "POST", "/projects/synthetic/publish", pub, internal);
  obs.push({
    check: "publish repeated with an identical body",
    statuses: [p1.status, p2.status],
    enqueued: env.PIN_QUEUE.sent.length,
  });
  env.DB.raw.exec(`UPDATE projects SET status='live', contract_address='${PROJECT}'`);
  const p3 = await req(
    env,
    "POST",
    "/projects/synthetic/publish",
    { ...pub, bundle_cid: "bafySyntheticReplacement", release_tag: "v2.0.0" },
    internal,
  );
  obs.push({
    check: "publish a different CID while live",
    status: p3.status,
    storedCid: env.DB.raw.prepare("SELECT bundle_cid c FROM projects").get().c,
  });
  env = mk();
  seedProject(env.DB, "review");
  env.SESSIONS.map.set("session:s1", "u1");
  env.DB.raw.exec("UPDATE users SET role='curator'");
  const ap = await req(env, "POST", "/projects/synthetic/approve", undefined, session);
  obs.push({
    check: "one curator approves a project they own as artist; no revision is supplied",
    status: ap.status,
    projectStatus: env.DB.raw.prepare("SELECT status s FROM projects").get().s,
    auditDetails: JSON.parse(
      env.DB.raw
        .prepare("SELECT details_json d FROM audit_log WHERE action='project.approve'")
        .get()?.d ?? "null",
    ),
  });
  env = mk();
  seedProject(env.DB);
  env.SESSIONS.map.set("session:s1", "u1");
  const pv = await req(
    env,
    "POST",
    "/projects/synthetic/preview",
    { token_hash: "0x" + "ab".repeat(32) },
    session,
  );
  obs.push({
    check: "preview job message",
    status: pv.status,
    messageKeys: Object.keys(env.RENDER_QUEUE.sent[0]).sort(),
    hasCid: "cid" in env.RENDER_QUEUE.sent[0],
  });
  env.DB.raw.exec(
    `INSERT INTO editions(id,project_id,token_id,token_hash,owner_address,minted_at) VALUES('${PROJECT}:0','p1',0,'0x00','${A}',0)`,
  );
  const phys = {
    print_spec: { paper: "synthetic", size: "A3" },
    shipping_address: "SYNTHETIC ADDRESS",
  };
  const requestPhysical = () =>
    withFetch(
      async () => new Response("", { status: 599 }),
      () => req(env, "POST", `/editions/${PROJECT}:0/request-physical`, phys, session),
    );
  const q1 = await requestPhysical(),
    q2 = await requestPhysical();
  obs.push({
    check: "physical request authorised by the D1 owner cache, then repeated",
    statuses: [q1.result.status, q2.result.status],
    outboundRequests: q1.calls.length + q2.calls.length,
  });
  // Tiny price: is the repository created before the wei conversion throws?
  env = mk();
  seedProject(env.DB);
  env.SESSIONS.map.set("session:s1", "u1");
  const { privateKey } = (await import("node:crypto")).generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  Object.assign(env, {
    GITHUB_APP_ID: "1",
    GITHUB_APP_INSTALLATION_ID: "1",
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
  });
  const gh = async (r) => {
    const u = new URL(r.url).pathname;
    if (u.endsWith("access_tokens"))
      return Response.json({ token: "synthetic", expires_at: "2999-01-01T00:00:00Z" });
    if (u.endsWith("/generate")) return new Response("Not Found", { status: 404 });
    if (r.method === "GET") return new Response("", { status: 404 });
    return Response.json({ full_name: "GeneratedArt/art-tiny", clone_url: "x", html_url: "x" });
  };
  const tiny = await withFetch(gh, () =>
    req(
      env,
      "POST",
      "/projects",
      { title: "Tiny", slug: "tiny", edition_size: 1, price_eth: 0.0000001 },
      session,
    ),
  );
  obs.push({
    check: "price_eth=1e-7 with no org template",
    status: tiny.result.status,
    message: tiny.result.body.message ?? null,
    githubCalls: tiny.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`),
    projectRows: env.DB.raw.prepare("SELECT COUNT(*) c FROM projects WHERE slug='tiny'").get().c,
  });
  receipt(
    "api",
    [
      "workers/api/src/index.ts",
      "workers/api/src/routes/projects.ts",
      "workers/api/src/routes/editions.ts",
      "workers/api/src/lib/github-app.ts",
      "workers/api/migrations/0001_init.sql",
    ],
    {
      dependencies: Object.fromEntries(
        ["hono", "zod", "siwe", "ulid"].map((d) => [d, depVersion(d)]),
      ),
      observations: obs,
    },
  );
}

fs.rmSync(work, { recursive: true, force: true });
