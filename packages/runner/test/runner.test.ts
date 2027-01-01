import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { parseTap, Redactor } from "@generatedart/ci-receipts";
import { digestOf, loadPolicy, ReceiptLog, sha256 } from "@generatedart/security-policy";
import { InputRejected, readRegular, snapshotInput } from "../src/input.ts";
import {
  Runner,
  PROFILES,
  verifyResourceReadback,
  testExecutor,
  type Job,
  type RunContext,
  type RunOutcome,
  type RunReceipt,
} from "../src/index.ts";

const root = process.getuid?.() === 0;
const stateDir = mkdtempSync(join(root ? "/run" : tmpdir(), "gart-test-"));
const inputs = mkdtempSync(join(tmpdir(), "gart-input-"));
chmodSync(stateDir, 0o711);
const log = new ReceiptLog(loadPolicy());
const runner = await Runner.create({ stateDir, log });
const available = runner.capability.status === "AVAILABLE";
const needsBoundary = { skip: available ? false : `BLOCKED: ${runner.capability.blockedBy}` };
after(() => {
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(inputs, { recursive: true, force: true });
});

const ctx: RunContext = {
  subject: "runner-agent",
  profile: "engineering-runner",
  project: "generatedart-model",
  now: 1,
  halted: false,
  instructionOrigin: "task",
  usage: { requests: 0, bytes: 0, wallMs: 0 },
  resourceClassification: "internal",
};
let n = 0;
function input(files: Record<string, string>): string {
  const dir = join(inputs, `i${n++}`);
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), data);
  }
  return dir;
}
const job = (over: Partial<Job> = {}): Job => ({
  schema: "generatedart.job/v1",
  jobId: "job-1",
  profile: "node-script",
  entries: ["main.js"],
  artifacts: [],
  ...over,
});
const script = (code: string, over: Partial<Job> = {}, signal?: AbortSignal) =>
  runner.run(job(over), input({ "main.js": code }), ctx, signal);
const nothingLeft = () => {
  assert.deepEqual(
    readdirSync(stateDir).filter((x) => x.startsWith("job-")),
    [],
  );
  assert.deepEqual(readdirSync(join(stateDir, "runc")), []);
  assert.ok(!readFileSync("/proc/self/mountinfo", "utf8").includes(`${stateDir}/job-`));
};
const failsClosed = (
  r: Awaited<ReturnType<typeof script>>,
  outcome: RunOutcome,
  reason: string | null = null,
) => {
  assert.deepEqual([r.receipt.outcome, r.receipt.reason], [outcome, reason]);
  assert.equal(r.evidence, null);
  assert.deepEqual(
    [r.receipt.stdout, r.receipt.artifacts, r.receipt.survivors, r.receipt.clean],
    [null, [], 0, true],
  );
  if (available) nothingLeft();
};

test(
  "the boundary is present where the host promises one",
  {
    skip:
      process.env["GART_REQUIRE_RUNNER"] === "1"
        ? false
        : "set GART_REQUIRE_RUNNER=1 to fail instead of skipping",
  },
  () => {
    assert.equal(runner.capability.blockedBy, null);
  },
);

test("an unpinned toolchain or missing runtime is BLOCKED and nothing is executed", async () => {
  const marker = join(inputs, "executed");
  const fake = join(inputs, "node");
  writeFileSync(fake, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  const dir = mkdtempSync(join(root ? "/run" : tmpdir(), "gart-test-"));
  const otherDir = mkdtempSync(join(root ? "/run" : tmpdir(), "gart-test-"));
  const path = process.env["PATH"];
  try {
    const unpinned = await Runner.create({ stateDir: dir, nodePath: fake });
    // A genuine executable that is simply not the reviewed one.
    const other = await Runner.create({ stateDir: otherDir, nodePath: "/usr/bin/true" });
    if (available) assert.equal(other.capability.blockedBy, "toolchainPinned");
    process.env["PATH"] = "/nonexistent";
    const noRuntime = await Runner.create({ stateDir: dir });
    for (const r of [unpinned, other, noRuntime]) {
      assert.deepEqual([r.capability.status, r.capability.level], ["BLOCKED", "none"]);
      const result = await r.run(
        job(),
        input({ "main.js": `require("fs").writeFileSync(${JSON.stringify(marker)},"")` }),
        ctx,
      );
      assert.equal(result.receipt.outcome, "BLOCKED");
      assert.equal(result.receipt.policyDecision, "ISOLATION_BLOCKED");
      assert.equal(result.evidence, null);
    }
    assert.ok(!existsSync(marker), "there is no fallback to ordinary execution");
  } finally {
    process.env["PATH"] = path;
    for (const d of [dir, otherDir]) rmSync(d, { recursive: true, force: true });
  }
});

test("requests outside the allowlist fail before launch", async () => {
  const cases: [unknown, string][] = [
    [job({ profile: "bash" }), "PROFILE_NOT_APPROVED"],
    [job({ profile: "constructor" }), "PROFILE_NOT_APPROVED"],
    [{ ...job(), argv: ["sh"] }, "JOB_SCHEMA"],
    [{ ...job(), env: { A: "1" } }, "JOB_SCHEMA"],
    [{ ...job(), schema: "generatedart.job/v2" }, "JOB_SCHEMA"],
    [job({ entries: ["../main.js"] }), "BAD_PATH"],
    [job({ entries: ["-e"] }), "BAD_PATH"],
    [job({ entries: ["--inspect"] }), "BAD_PATH"],
    [job({ entries: ["/bin/sh"] }), "BAD_PATH"],
    [job({ entries: [] }), "ENTRY_COUNT"],
    [job({ entries: ["a.js", "b.js"] }), "ENTRY_COUNT"],
    [job({ limits: { wallMs: 10 ** 9 } }), "LIMIT_RAISED"],
    [job({ limits: { memoryBytes: 2 ** 40 } }), "LIMIT_RAISED"],
    [job({ artifacts: [{ path: "../x", maxBytes: 1, format: "bytes" }] }), "BAD_PATH"],
  ];
  for (const [bad, reason] of cases) {
    const r = await runner.run(bad, "/nonexistent", ctx);
    failsClosed(r, "REJECTED", reason);
    assert.equal(r.receipt.policyDecision, "NOT_EVALUATED");
    assert.equal(r.receipt.wallMs, 0);
  }
});

test("the policy engine is consulted for every job", needsBoundary, async () => {
  const dir = input({ "main.js": "" });
  failsClosed(await runner.run(job(), dir, { ...ctx, halted: true }), "DENIED", "HALTED");
  failsClosed(
    await runner.run(job(), dir, { ...ctx, instructionOrigin: "repository" }),
    "DENIED",
    "INJECTED_INSTRUCTION",
  );
  failsClosed(
    await runner.run(job(), dir, { ...ctx, profile: "typescript-engineer" }),
    "DENIED",
    "NOT_GRANTED",
  );
  assert.equal(log.receipts.at(-1)!.reason, "NOT_GRANTED");
});

test(
  "an approved test suite runs and its TAP output parses, failures included",
  needsBoundary,
  async () => {
    const dir = input({
      "a.test.js": `const t=require("node:test"),a=require("assert");t("good",()=>{});t("bad",()=>a.equal(1,2));t("later",{skip:true},()=>{});`,
    });
    const r = await runner.run(job({ profile: "node-test", entries: ["a.test.js"] }), dir, ctx);
    assert.equal(r.receipt.outcome, "COMPLETED");
    assert.equal(
      r.receipt.exitCode,
      1,
      "a failing suite is a valid observation, not a runner error",
    );
    const report = parseTap(r.evidence!.stdout.toString(), "a", new Redactor());
    assert.deepEqual(
      [report.complete, ...report.assertions.map((x) => x.outcome)],
      [true, "pass", "fail", "skip"],
    );
    assert.match(r.receipt.inputDigest!, /^sha256:[0-9a-f]{64}$/);
    nothingLeft();
  },
);

test("T02 links, pipes and hostile names in the input are refused", needsBoundary, async () => {
  const link = input({ "main.js": "" });
  symlinkSync("/etc/hostname", join(link, "link"));
  failsClosed(await runner.run(job(), link, ctx), "REJECTED", "NOT_A_REGULAR_FILE");
  const dirLink = input({ "main.js": "" });
  symlinkSync("/etc", join(dirLink, "dir"));
  failsClosed(await runner.run(job(), dirLink, ctx), "REJECTED", "NOT_A_REGULAR_FILE");
  const target = input({ "main.js": "" });
  symlinkSync(target, `${target}-link`);
  for (const root of [`${target}-link`, `${target}-link/`, `${target}-link/.`])
    failsClosed(await runner.run(job(), root, ctx), "REJECTED", "NOT_A_DIRECTORY");
  const pipe = input({ "main.js": "" });
  assert.equal(spawnSync("mkfifo", [join(pipe, "p")]).status, 0);
  failsClosed(await runner.run(job(), pipe, ctx), "REJECTED", "NOT_A_REGULAR_FILE");
  failsClosed(
    await runner.run(job(), input({ "main.js": "", ".git/hooks/x": "" }), ctx),
    "REJECTED",
    "BAD_PATH",
  );
  failsClosed(await runner.run(job(), input({ "other.js": "" }), ctx), "REJECTED", "ENTRY_MISSING");
  failsClosed(
    await runner.run(job(), input({ "main.js": "x".repeat(17 * 1024 * 1024) }), ctx),
    "REJECTED",
    "TOO_LARGE",
  );
});

test("host environment, files, sockets and network are out of reach", needsBoundary, async () => {
  process.env["SYNTHETIC_CREDENTIAL"] = "SYNTHETIC-SENSITIVE-MARKER";
  const hostFile = join(inputs, "host-only.txt");
  writeFileSync(hostFile, "x", { mode: 0o644 });
  const r = await script(`
    const net=require("net"),fs=require("fs"),dgram=require("dgram"),dns=require("dns");
    const tcp=(o)=>new Promise(d=>{const s=net.connect(o);s.on("connect",()=>d("OPEN"));s.on("error",e=>d(e.code));setTimeout(()=>d("HANG"),3000)});
    const udp=()=>new Promise(d=>{const s=dgram.createSocket("udp4");s.on("error",e=>d(e.code));s.send("x",53,"192.0.2.1",e=>d(e?e.code:"SENT"))});
    (async()=>{console.log(JSON.stringify({env:process.env.SYNTHETIC_CREDENTIAL??null,file:fs.existsSync(${JSON.stringify(hostFile)}),
      docker:fs.existsSync("/var/run/docker.sock"),tcp:await tcp({host:"192.0.2.1",port:80}),v6:await tcp({host:"2001:db8::1",port:80}),udp:await udp(),
      dns:await new Promise(d=>dns.lookup("example.test",e=>d(e?"FAILED":"RESOLVED"))),abstract:await tcp({path:"\\0dbus"})}));process.exit(0)})()`);
  delete process.env["SYNTHETIC_CREDENTIAL"];
  assert.equal(r.receipt.outcome, "COMPLETED");
  const seen = JSON.parse(r.evidence!.stdout.toString()) as Record<string, unknown>;
  // The code depends on whether the host kernel has IPv6 at all.
  assert.ok(["ENETUNREACH", "EAFNOSUPPORT"].includes(seen["v6"] as string));
  delete seen["v6"];
  assert.deepEqual(seen, {
    env: null,
    file: false,
    docker: false,
    tcp: "ENETUNREACH",
    udp: "ENETUNREACH",
    dns: "FAILED",
    abstract: "ECONNREFUSED",
  });
});

test(
  "T08 time, memory, process and output limits stop the job and its descendants",
  needsBoundary,
  async () => {
    const detached = `require("child_process").spawn(process.execPath,["-e","for(;;);"],{detached:true,stdio:"ignore"}).unref();`;
    const start = Date.now();
    failsClosed(
      await script(`${detached}console.log("partial");for(;;);`, { limits: { wallMs: 600 } }),
      "TIMEOUT",
    );
    assert.ok(Date.now() - start < 6000);
    failsClosed(
      await script(`const a=[];for(;;)a.push(Buffer.alloc(4<<20,1))`, {
        limits: { memoryBytes: 80 * 1024 * 1024 },
      }),
      "OOM_KILLED",
    );
    // The parent survives and exits 0, but the child's death still voids it.
    failsClosed(
      await script(
        `require("child_process").spawnSync(process.execPath,["-e","const a=[];for(;;)a.push(Buffer.alloc(4<<20,1))"]);console.log("fine")`,
        { limits: { memoryBytes: 120 * 1024 * 1024 } },
      ),
      "OOM_KILLED",
    );
    failsClosed(
      await script(
        `const c=require("child_process");for(let i=0;i<40;i++)c.spawn(process.execPath,["-e","setTimeout(()=>{},9000)"],{stdio:"ignore"}).on("error",()=>{});setTimeout(()=>process.exit(0),400)`,
      ),
      "PID_LIMIT",
    );
    failsClosed(
      await script(
        `const b="x".repeat(65536);const f=()=>{while(process.stdout.write(b));process.stdout.once("drain",f)};f()`,
        { limits: { stdioBytes: 100_000 } },
      ),
      "OUTPUT_LIMIT",
    );
  },
);

test("cancellation works before and during a run", needsBoundary, async () => {
  failsClosed(await script("for(;;);", {}, AbortSignal.abort()), "CANCELLED");
  const c = new AbortController();
  setTimeout(() => {
    c.abort();
  }, 500);
  failsClosed(await script("for(;;);", {}, c.signal), "CANCELLED");
});

test("T11 only complete, declared and valid artifacts are released", needsBoundary, async () => {
  const want = (path: string, format: "utf8" | "json" | "bytes" = "json", maxBytes = 1000) => ({
    artifacts: [{ path, format, maxBytes }],
  });
  const write = (path: string, data: string) =>
    `require("fs").mkdirSync(require("path").dirname("/output/${path}"),{recursive:true});require("fs").writeFileSync("/output/${path}",${JSON.stringify(data)});`;
  const good = await script(write("r/a.json", "{}") + write("extra.txt", "x"), want("r/a.json"));
  assert.equal(good.receipt.outcome, "COMPLETED");
  assert.equal(good.evidence!.artifacts.get("r/a.json")!.toString(), "{}");
  assert.deepEqual([good.receipt.artifacts.length, good.receipt.undeclaredFiles], [1, 1]);

  failsClosed(
    await script(write("a.json", "{}") + "for(;;);", {
      ...want("a.json"),
      limits: { wallMs: 600 },
    }),
    "TIMEOUT",
  );
  failsClosed(await script("", want("a.json")), "ARTIFACT_REJECTED", "ARTIFACT_MISSING");
  failsClosed(await script("", want("d/a.json")), "ARTIFACT_REJECTED", "ARTIFACT_MISSING");
  failsClosed(
    await script(write("a.json", "{"), want("a.json")),
    "ARTIFACT_REJECTED",
    "ARTIFACT_FORMAT",
  );
  failsClosed(
    await script(write("a.json", `"${"x".repeat(2000)}"`), want("a.json")),
    "ARTIFACT_REJECTED",
    "ARTIFACT_TOO_LARGE",
  );
  // Links resolve on the host if followed, so they must not be.
  failsClosed(
    await script(`require("fs").symlinkSync("/etc/hostname","/output/a")`, want("a", "utf8")),
    "ARTIFACT_REJECTED",
    "ARTIFACT_NOT_A_FILE",
  );
  failsClosed(
    await script(`require("fs").symlinkSync("/etc","/output/d")`, want("d/hostname", "utf8")),
    "ARTIFACT_REJECTED",
    "ARTIFACT_NOT_A_FILE",
  );
});

test("a second job sees nothing from the first", needsBoundary, async () => {
  await script(
    `for(const d of ["/scratch","/output","/dev/shm"])try{require("fs").writeFileSync(d+"/sentinel","x")}catch{}`,
  );
  const r = await script(
    `const fs=require("fs");console.log(JSON.stringify([fs.readdirSync("/scratch"),fs.readdirSync("/output"),fs.readdirSync("/input")]))`,
  );
  assert.deepEqual(JSON.parse(r.evidence!.stdout.toString()), [[], [], ["main.js"]]);
});

test("concurrent jobs do not see each other", needsBoundary, async () => {
  const code = (id: string) =>
    `const fs=require("fs");fs.writeFileSync("/scratch/${id}","");setTimeout(()=>console.log(fs.readdirSync("/scratch").join()+":"+fs.readdirSync("/proc").filter(x=>/^[0-9]+$/.test(x)).length),300)`;
  const out = (await Promise.all(["a", "b", "c"].map((id) => script(code(id))))).map((r) =>
    r.evidence!.stdout.toString().trim(),
  );
  assert.deepEqual(out, ["a:1", "b:1", "c:1"]);
});

test("a changed source directory cannot affect a running job", needsBoundary, async () => {
  const dir = input({
    "main.js": `setTimeout(()=>console.log(require("fs").readFileSync("/input/data","utf8")),700)`,
    data: "before",
  });
  const pending = runner.run(job(), dir, ctx);
  setTimeout(() => {
    writeFileSync(join(dir, "data"), "after");
  }, 200);
  assert.equal((await pending).evidence!.stdout.toString(), "before\n");
});

test("receipts carry no job output", needsBoundary, async () => {
  const marker = "SYNTHETIC-SENSITIVE-MARKER";
  for (const r of [
    await script(`console.log("${marker}");console.error("${marker}")`),
    await script(`console.log("${marker}");for(;;);`, { limits: { wallMs: 500 } }),
  ]) {
    assert.ok(!JSON.stringify(r.receipt).includes(marker));
  }
});

test("state left by a killed runner is swept, including its container", needsBoundary, async () => {
  const dir = input({ "main.js": `for(;;);` });
  const helper = join(inputs, "helper.ts");
  writeFileSync(
    helper,
    `import { Runner } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).pathname)};
    const r = await Runner.create({ stateDir: ${JSON.stringify(stateDir)} }); console.log("ready");
    await r.run(${JSON.stringify(job())}, ${JSON.stringify(dir)}, ${JSON.stringify(ctx)});`,
  );
  const child = spawn(process.execPath, [helper], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise<void>((ok) =>
    child.stdout.on("data", (d: Buffer) => {
      if (d.toString().includes("ready")) ok();
    }),
  );
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(readdirSync(join(stateDir, "runc")).length, 1, "the job is running");
  child.kill("SIGKILL");
  await new Promise((r) => child.on("close", r));
  // Nobody sweeps here. The watchdog alone has to stop the container.
  const deadline = Date.now() + 5000;
  while (readdirSync(join(stateDir, "runc")).length > 0 && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(readdirSync(join(stateDir, "runc")), [], "stopped without a new runner");
  const next = await Runner.create({ stateDir });
  assert.equal(next.capability.status, "AVAILABLE");
  nothingLeft();
});

test("a container without a job directory is swept", needsBoundary, async () => {
  // A foreign job directory with a dead owner, whose container tag was lost.
  const dir = join(stateDir, "job-orphan");
  mkdirSync(join(dir, "output"), { recursive: true });
  writeFileSync(join(dir, "owner"), "1:0");
  const id = "gart-0123456789abcdef";
  mkdirSync(join(stateDir, "runc", id));
  const next = await Runner.create({ stateDir });
  assert.equal(next.capability.status, "AVAILABLE");
  assert.ok(!existsSync(dir));
  rmSync(join(stateDir, "runc", id), { recursive: true, force: true });
});

test("artifacts share one output limit, whatever the job declares", needsBoundary, async () => {
  const paths = ["a", "b", "c"];
  const r = await script(
    `const fs=require("fs");for(const p of ${JSON.stringify(paths)}){const f=fs.openSync("/output/"+p,"w");fs.ftruncateSync(f,8<<20)}`,
    { artifacts: paths.map((path) => ({ path, format: "bytes", maxBytes: 2 ** 31 })) },
  );
  failsClosed(r, "ARTIFACT_REJECTED", "ARTIFACT_TOO_LARGE");
});

test("a test entry that is a pattern is refused", async () => {
  for (const entry of ["[a].test.js", "{a,b}.test.js", "a!(b).js", "+(a).js", "@(a).js"])
    failsClosed(
      await runner.run(job({ profile: "node-test", entries: [entry] }), "/nonexistent", ctx),
      "REJECTED",
      "ENTRY_IS_PATTERN",
    );
});

test("a directory swapped for a link during the copy is not followed", () => {
  const outside = input({ secret: "OUTSIDE" });
  const dir = input({ "d/secret": "inside" });
  const swapper = spawn(
    process.execPath,
    [
      "-e",
      `const fs=require("fs");for(;;){try{fs.renameSync("d","x");fs.symlinkSync(${JSON.stringify(outside)},"d");fs.unlinkSync("d");fs.renameSync("x","d")}catch{}}`,
    ],
    { cwd: dir, stdio: "ignore" },
  );
  try {
    let copied = 0;
    for (let i = 0; i < 3000; i++) {
      const target = mkdtempSync(join(inputs, "t-"));
      try {
        const got = snapshotInput(dir, target, { inputBytes: 1000, inputFiles: 10 });
        for (const path of got.files) {
          assert.equal(readFileSync(join(target, path), "utf8"), "inside");
          copied++;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        assert.ok(err instanceof InputRejected || code === "ENOENT", String(err));
      }
      rmSync(target, { recursive: true });
    }
    assert.ok(copied > 0, "some copies must succeed, or this proves nothing");
  } finally {
    swapper.kill("SIGKILL");
  }
  assert.throws(() => readRegular(dir, 10), InputRejected);
});

test("untrusted artwork is not accepted: this runner never claims a VM boundary", () => {
  assert.ok(["none", "container"].includes(runner.capability.level));
});

test("a job stops when its watchdog is killed", needsBoundary, async () => {
  const running = script("for(;;);", { limits: { wallMs: 8000 } });
  await new Promise((r) => setTimeout(r, 1000));
  const watchdogs = readdirSync("/proc").filter((pid) => {
    try {
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      // The shell also starts helpers with the same arguments. Ours is the direct child.
      const parent = /^PPid:\t(\d+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
      return (
        args.includes("watchdog") &&
        args.some((a) => a.startsWith(stateDir)) &&
        Number(parent) === process.pid
      );
    } catch {
      return false;
    }
  });
  assert.equal(watchdogs.length, 1);
  process.kill(Number(watchdogs[0]), "SIGKILL");
  failsClosed(await running, "WATCHDOG_LOST");
  nothingLeft();
});

const REPORTER = `export default async function* (events) {
  for await (const { type, data } of events)
    if (type === "test:pass" || type === "test:fail") yield JSON.stringify([data.name, type]) + "\\n";
}`;
function executor(receipts: RunReceipt[] = [], with_ = runner) {
  const reporter = join(input({ "reporter.ts": REPORTER }), "reporter.ts");
  return testExecutor(with_, {
    context: () => ctx,
    reporter,
    parse: (text) => ({
      tests: text
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as [string, string]),
      coverage: [],
    }),
    onReceipt: (r) => receipts.push(r),
  });
}
const spec = (directory: string, over: object = {}) => ({
  directory,
  subject: directory,
  files: ["a.test.mjs"],
  coverage: false,
  timeoutMs: 20_000,
  ...over,
});
const head = `import { test } from "node:test"; import assert from "node:assert"; import fs from "node:fs";`;

test(
  "a verifier's tests run in the container against a separate subject",
  needsBoundary,
  async () => {
    const receipts: RunReceipt[] = [];
    const e = executor(receipts);
    assert.equal(e.isolation, "container");
    const oracle = input({
      "a.test.mjs": `${head}
      const { v } = await import(process.env.GART_SUBJECT + "/v.mjs");
      test("value", () => assert.equal(v, 1));
      test("contained", () => {
        assert.notEqual(process.getuid(), 0);
        assert.ok(!fs.existsSync(${JSON.stringify(inputs)}));
        assert.throws(() => fs.writeFileSync("x", ""), { code: "EROFS" });
      });
      test("no debugger", async () => {
        for (const pid of [1, process.ppid, process.pid]) process.kill(pid, "SIGUSR1");
        await new Promise((r) => setTimeout(r, 300));
        await assert.rejects(fetch("http://127.0.0.1:9229/json"));
      });`,
    });
    const run = (v: number) =>
      e.run(spec(oracle, { subject: input({ "v.mjs": `export const v = ${v};` }) }));
    const good = await run(1);
    assert.deepEqual(good, {
      status: "completed",
      exitCode: 0,
      coverage: [],
      tests: [
        ["value", "test:pass"],
        ["contained", "test:pass"],
        ["no debugger", "test:pass"],
      ],
    });
    const bad = await run(2);
    assert.deepEqual(
      [bad.status, bad.exitCode, bad.tests[0]],
      ["completed", 1, ["value", "test:fail"]],
    );
    assert.ok(receipts.length === 2 && receipts.every((r) => r.outcome === "COMPLETED" && r.clean));
    nothingLeft();
  },
);

test("a run without evidence never looks like a test result", needsBoundary, async () => {
  const e = executor();
  const status = async (code: string, over: object = {}) => {
    const r = await e.run(spec(input({ "a.test.mjs": head + code }), over));
    if (r.status !== "completed") assert.deepEqual([r.tests, r.exitCode], [[], null]);
    return r.status;
  };
  assert.equal(await status("", { files: [] }), "no_tests");
  assert.equal(await status(`for(;;);`, { timeoutMs: 1500 }), "timeout");
  assert.equal(await status("", { timeoutMs: NaN }), "blocked");
  for (const file of ["*.test.mjs", "../a.test.mjs", "--eval=1", "[a].test.mjs"])
    assert.equal(await status(`test("x", () => {});`, { files: [file] }), "blocked", file);
  const alone = `test("x", () => {});`;
  mkdirSync(join(inputs, "with-dir", "d.test.mjs"), { recursive: true });
  writeFileSync(join(inputs, "with-dir", "a.test.mjs"), head + alone);
  for (const gone of ["gone.test.mjs", "d.test.mjs"]) {
    const r = await e.run(spec(join(inputs, "with-dir"), { files: ["a.test.mjs", gone] }));
    assert.deepEqual([r.status, r.tests], ["blocked", []], gone);
  }
  const killer = `test("x", () => {}); test("y", async () => {
    process.kill(process.ppid, "SIGKILL"); await new Promise((r) => setTimeout(r, 500)); });`;
  for (const signal of ["SIGKILL", "SIGTERM", "SIGINT"])
    assert.equal(await status(killer.replace("SIGKILL", signal)), "blocked", signal);
  // The file has reported a pass when the run is stopped, and its failure is still to come.
  const early = `test("first", () => {});
    test("stop", async () => { const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await wait(500); process.kill(process.ppid, "SIGTERM"); await wait(500); assert.fail(); });`;
  assert.equal(await status(early), "blocked", "stopped after a result");
  // Node reports both of these files as one passing test.
  assert.equal(await status(""), "blocked", "no tests");
  const exits = `test("a", () => process.exit(0)); test("b", () => assert.fail());`;
  assert.equal(await status(exits), "blocked", "left before its failure");
  // Node ignores test files in this directory.
  const dropped = input({
    "a.test.mjs": head + alone,
    "node_modules/m/n.test.mjs": `${head} test("n", () => assert.fail());`,
  });
  const files = ["a.test.mjs", "node_modules/m/n.test.mjs"];
  assert.equal((await e.run(spec(dropped, { files }))).status, "blocked", "a dropped file");
  // The place of a test is where it was written, which says nothing about the files that ran.
  const shared = `${head} export const suite = (n) => test(n, () => {});`;
  const helped = input({
    "a.test.mjs": `import { suite } from "./shared.mjs"; suite("a");`,
    "shared.mjs": shared,
  });
  assert.equal((await e.run(spec(helped))).status, "completed", "tests from a helper");
  const pretend = input({
    "a.test.mjs": `import { suite } from "./node_modules/m/n.test.mjs"; suite("a");`,
    "node_modules/m/n.test.mjs": shared,
  });
  assert.equal((await e.run(spec(pretend, { files }))).status, "blocked", "imported, but not run");
  const several = input({
    "a.test.mjs": head + alone,
    "b/b.test.mjs": head + alone,
    "c.test.mjs": "throw 1;",
  });
  const all = { files: ["a.test.mjs", "b/b.test.mjs", "c.test.mjs"] };
  const mixed = await e.run(spec(several, all));
  assert.deepEqual([mixed.status, mixed.exitCode], ["completed", 1], "a crash");
  assert.equal((await e.run(spec(several, { ...all, coverage: true }))).status, "completed");
  // Text that is not a report blocks the run.
  assert.equal(
    await status(`test("x", () => fs.writeFileSync("/proc/1/fd/1", "not a report\\n"));`),
    "blocked",
  );
  const linked = input({ "a.test.mjs": `${head} test("x", () => {});` });
  symlinkSync("/etc/hostname", join(linked, "link"));
  assert.equal((await e.run(spec(linked))).status, "blocked");
  nothingLeft();
});

test("a host without a boundary blocks the verifier's tests", async () => {
  const empty = join(input({ x: "" }), "state");
  const none = await Runner.create({ stateDir: empty, nodePath: "/nonexistent" });
  const e = executor([], none);
  assert.equal(e.isolation, "none");
  const r = await e.run(spec(input({ "a.test.mjs": `${head} test("x", () => {});` })));
  assert.deepEqual(r, { status: "blocked", exitCode: null, tests: [], coverage: [] });
});

test("frozen probe and copied receipt cannot substitute for measured execution", async () => {
  assert.ok(Object.isFrozen(runner.capability));
  assert.ok(Object.isFrozen(runner.capability.checks));
  const result = await runner.run(job({ profile: "unregistered-compiler" }), inputs, ctx);
  assert.equal(result.receipt.outcome, "REJECTED");
  assert.equal(
    runner.verifies({ ...result, receipt: { ...result.receipt, outcome: "COMPLETED" } }),
    false,
  );
  assert.equal(
    (await executor().run(spec("unused", { signal: AbortSignal.abort() }))).status,
    "cancelled",
  );
});

test(
  "qualified result binds captured bytes through the trusted runner instance",
  needsBoundary,
  async () => {
    const result = await script('console.log("synthetic");');
    assert.equal(runner.verifies(result), true);
    assert.equal(runner.verifies({ ...result }), false);
    assert.ok(result.evidence);
    result.evidence.stdout.fill(0);
    assert.equal(runner.verifies(result), false);
  },
);

test("bound jobs require a current approval before inspecting an input directory", async () => {
  const dir = "/nonexistent";
  for (const current of [
    () => null,
    () => {
      throw new Error("private");
    },
  ]) {
    const result = await runner.runBound(job(), dir, ctx, current);
    assert.deepEqual(
      [result.receipt.outcome, result.receipt.reason, result.evidence],
      ["DENIED", "EXECUTION_APPROVAL_UNAVAILABLE", null],
    );
    assert.equal(result.receipt.inputDigest, null);
  }
  const expired = await runner.runBound(job(), dir, ctx, () => ({
    approval: {
      schema: "generatedart.execution-approval/v1",
      project: ctx.project,
      jobDigest: digestOf(job()),
      inputDigest: sha256("input"),
      toolchainDigest: sha256("toolchain"),
      policyDigest: runner.identity.policyDigest,
      expiresAt: ctx.now + 1,
    },
    now: ctx.now + 1,
  }));
  assert.equal(expired.receipt.reason, "EXECUTION_APPROVAL_EXPIRED");
  assert.equal(expired.evidence, null);
});

test(
  "a withdrawn approval prevents artifact release after real teardown",
  needsBoundary,
  async () => {
    const source = 'require("node:fs").writeFileSync("/output/fixture.txt", "original fixture");';
    const requested = job({ artifacts: [{ path: "fixture.txt", maxBytes: 64, format: "utf8" }] });
    const dir = input({ "main.js": source });
    const { policyDigest, toolchainDigest } = runner.identity;
    assert.ok(toolchainDigest);
    const authorization = {
      approval: {
        schema: "generatedart.execution-approval/v1" as const,
        project: ctx.project,
        jobDigest: digestOf(requested),
        inputDigest: digestOf([["main.js", sha256(source)]]),
        toolchainDigest,
        policyDigest,
        expiresAt: ctx.now + 100,
      },
      now: ctx.now,
    };
    let reads = 0;
    const revoked = await runner.runBound(requested, dir, ctx, () =>
      ++reads < 3 ? authorization : null,
    );
    assert.equal(reads, 3);
    assert.equal(revoked.receipt.clean, true);
    assert.ok(revoked.receipt.resourceReadback);
    assert.deepEqual(
      [
        revoked.receipt.outcome,
        revoked.receipt.reason,
        revoked.receipt.artifacts,
        revoked.evidence,
      ],
      ["DENIED", "EXECUTION_APPROVAL_UNAVAILABLE", [], null],
    );
    const rerun = await runner.runBound(requested, dir, ctx, () => authorization);
    assert.equal(runner.verifies(rerun), true);
    assert.equal(rerun.evidence?.artifacts.get("fixture.txt")?.toString(), "original fixture");
  },
);

test("kernel readback must confirm memory, swap, CPU and process caps", () => {
  const profile = PROFILES.profiles["node-script"];
  assert.ok(profile);
  const limits = profile.limits;
  const result = {
    memoryLimit: limits.memoryBytes,
    swapLimit: limits.memoryBytes,
    cpuLimit: limits.cpus,
    pidsLimit: limits.pids,
    peakMemoryBytes: null,
  };
  assert.deepEqual(verifyResourceReadback(result, limits), {
    memoryBytes: limits.memoryBytes,
    memoryWithSwapBytes: limits.memoryBytes,
    cpus: limits.cpus,
    pids: limits.pids,
    peakMemoryBytes: null,
  });
  assert.ok(verifyResourceReadback(result, { ...limits, memoryBytes: limits.memoryBytes + 1 }));
  for (const name of ["memoryLimit", "swapLimit", "cpuLimit", "pidsLimit"] as const)
    assert.equal(verifyResourceReadback({ ...result, [name]: NaN }, limits), null);
  assert.equal(verifyResourceReadback({ ...result, pidsLimit: limits.pids + 1 }, limits), null);
});
