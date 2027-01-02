import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Devtools } from "../src/devtools.ts";
import { sha256 } from "@generatedart/security-policy";
import { browserPath, browserCgroupRoots, runBrowser, sweepCgroups } from "../src/browser.ts";
import { fixtureFiles, type FixtureName } from "../src/fixtures.ts";
import {
  AdmissionRegister,
  ARTWORK_HEADERS,
  ARTWORK_ORIGIN,
  auditEmbedding,
  BROWSER_LIMITS,
  HOST_ORIGIN,
  HOST_PAGE,
  IFRAME_SANDBOX,
  judge,
  probeSandbox,
  requestArtworkPreview,
  runFixture,
  verifiesFixture,
} from "../src/index.ts";
import { makeZip } from "../../ci-receipts/test/helpers.ts";

const capability = await probeSandbox();
const required = process.env["GART_REQUIRE_RUNNER"] === "1";
const skip = capability.fixtures === "AVAILABLE" ? false : `BLOCKED: ${capability.blockedBy}`;

const NOW = Date.parse("2026-01-01T00:00:00Z");
const context = {
  subject: "agent-1",
  profile: "artwork-browser",
  project: "generatedart-model",
  now: NOW,
  halted: false,
  instructionOrigin: "task" as const,
  usage: { requests: 0, bytes: 0, wallMs: 0 },
  resourceClassification: "internal",
};

test("T07 an admitted bundle is still refused, because there is no VM boundary", () => {
  const files = {
    "index.html": '<!doctype html><script src="./main.js"></script>',
    "main.js": "1",
  };
  const archive = makeZip(Object.entries(files).map(([name, data]) => ({ name, data })));
  const register = new AdmissionRegister();
  const rights = {
    recordDigest: sha256("r"),
    purpose: "isolated-preview",
    expiresAt: NOW + 1,
    revoked: false,
  };
  const admission = register.admit(
    archive,
    {
      expectedDigest: sha256(archive),
      assets: Object.entries(files).map(([path, data]) => ({
        path,
        digest: sha256(data),
        role: path === "index.html" ? "entry" : "asset",
      })),
      rights,
    },
    { now: NOW, libraries: [] },
  );
  assert.equal(admission.receipt.state, "preview");
  assert.ok(admission.files);
  const best = { ...capability, fixtures: "AVAILABLE" as const, level: "container" as const };
  for (const [profile, gpu] of [
    ["artwork-browser", false],
    ["shader-gpu", true],
  ] as const) {
    const ctx = { ...context, profile };
    const r = requestArtworkPreview(
      admission.files,
      admission.receipt.digest,
      best,
      ctx,
      { register, rights },
      { gpu },
    );
    assert.deepEqual([r.outcome, r.reason], ["DENIED", "ISOLATION_BLOCKED"]);
  }
  // A caller-supplied VM claim cannot change the measured boundary.
  const vm = { ...best, level: "vm" as "container" };
  const digest = admission.receipt.digest;
  const ask = (host: Parameters<typeof requestArtworkPreview>[4], extra = {}) =>
    requestArtworkPreview(admission.files ?? new Map(), digest, vm, { ...context, ...extra }, host)
      .reason;
  assert.equal(ask({ register, rights }), "ISOLATION_BLOCKED");
  assert.ok(register.covers(digest, admission.files, rights, NOW));
  assert.equal(register.covers(digest, admission.files, { ...rights, revoked: true }, NOW), false);
  assert.equal(
    ask({ register: new AdmissionRegister(), rights }, { admissionDigest: digest }),
    "ISOLATION_BLOCKED",
  );
  assert.equal(capability.artwork, "BLOCKED");
  assert.equal(capability.gpu, "BLOCKED");
});

test("only built-in fixtures can reach the browser", async () => {
  await assert.rejects(runFixture("../../x" as FixtureName, capability), /unknown fixture/);
  await assert.rejects(runFixture("constructor" as FixtureName, capability), /unknown fixture/);
  const none = { ...capability, fixtures: "BLOCKED" as const, blockedBy: "browser" };
  const { receipt, run } = await runFixture("still", none);
  assert.deepEqual(
    [receipt.outcome, receipt.reason, run],
    ["BLOCKED", "UNVERIFIED_CAPABILITY", null],
  );
  const usable = { ...capability, fixtures: "AVAILABLE" as const };
  assert.deepEqual(
    [(await runFixture("still", usable)).receipt.reason, Object.isFrozen(capability.checks)],
    ["UNVERIFIED_CAPABILITY", true],
  );
  for (const wallMs of [BROWSER_LIMITS.wallMs + 1, 0, NaN, 0.5]) {
    const raised = await runFixture("still", usable, { limits: { wallMs } });
    assert.equal(raised.receipt.reason, "LIMIT_RAISED");
  }
});

test("a missing or partial canary report never counts as isolation", () => {
  const run = {
    outcome: "RENDERED" as const,
    report: null as string | null,
    screenshot: null,
    browserVersion: null,
    events: { refusedRequests: 0, popups: 0, downloads: 0, workers: 0 },
    separateProcess: true,
    topNavigated: false,
    processes: {
      total: 1,
      unprivileged: true,
      ownNetwork: true,
      filtered: true,
      hostFilesHidden: true,
    },
    survivors: 0,
    clean: true,
    wallMs: 1,
  };
  assert.equal(judge("embed", run)["embed.fetchHost"], false);
  assert.equal(judge("embed", { ...run, report: "{" })["embed.eval"], false);
  assert.equal(judge("embed", { ...run, report: "null" })["embed.eval"], false);
  assert.equal(judge("embed", { ...run, report: '{"eval":"no answer"}' })["embed.eval"], false);
  assert.equal(judge("embed", { ...run, separateProcess: false })["embed.separateProcess"], false);
  assert.equal("direct.separateProcess" in judge("direct", run), false, "it could not fail there");
});

test("this policy passes its own audit and the product's observed embedding does not", () => {
  const ours = {
    sandbox: IFRAME_SANDBOX,
    csp: ARTWORK_HEADERS["content-security-policy"] ?? null,
    artworkOrigin: ARTWORK_ORIGIN,
    hostOrigin: HOST_ORIGIN,
  };
  assert.deepEqual(auditEmbedding(ours), []);
  // Values read from GeneratedArt/website at 363e142f, with a reserved gateway name.
  const product = auditEmbedding({
    sandbox: "allow-scripts allow-pointer-lock",
    csp: "default-src 'self' https://gateway.invalid; script-src 'self' 'unsafe-inline' https://gateway.invalid; connect-src 'self' https://gateway.invalid; object-src 'none'; base-uri 'none'",
    artworkOrigin: "https://render.invalid",
    hostOrigin: "https://app.invalid",
  });
  assert.deepEqual(product, [
    "iframe:allow-pointer-lock",
    "csp:connect-src",
    "csp:worker-src",
    "csp:frame-src",
    "csp:form-action",
    "csp:script-src",
    "csp:frame-ancestors",
    "csp:sandbox-missing-for-direct-capture",
  ]);
  assert.ok(
    auditEmbedding({ ...ours, sandbox: "allow-scripts allow-same-origin" }).includes(
      "iframe:allow-same-origin",
    ),
  );
  assert.ok(
    auditEmbedding({ ...ours, artworkOrigin: HOST_ORIGIN }).includes("origin:shared-with-host"),
  );
  // The first copy of a directive wins, as it does in a browser.
  assert.ok(
    auditEmbedding({ ...ours, csp: `connect-src *; ${ours.csp}` }).includes("csp:connect-src"),
  );
  assert.ok(auditEmbedding({ ...ours, sandbox: null, csp: null }).length > 5);
  for (const source of ["https:", "data:", "*", "https://*.x.invalid", "'strict-dynamic'", ""])
    assert.ok(
      auditEmbedding({ ...ours, csp: `script-src ${source}; ${ours.csp}` }).includes(
        "csp:script-src",
      ),
      source,
    );
  for (const wide of [
    "script-src-elem * 'unsafe-inline'",
    "script-src-attr 'unsafe-inline'",
    "img-src *",
    "default-src *",
    "child-src *",
    "future-src *",
    "font-src https:",
  ]) {
    const name = wide.split(" ")[0] ?? "";
    const found = auditEmbedding({ ...ours, csp: `${wide}; ${ours.csp}` });
    assert.ok(found.includes(`csp:${name}`), wide);
  }
  for (const source of ["*", "https:", "", "https://else.invalid"])
    assert.ok(
      auditEmbedding({ ...ours, csp: `frame-ancestors ${source}; ${ours.csp}` }).includes(
        "csp:frame-ancestors",
      ),
      source,
    );
});

test("a malformed browser message closes the connection and does not throw", async () => {
  for (const bad of ["{", "null", '{"method":"boom"}']) {
    const input = new PassThrough();
    const client = new Devtools(new PassThrough(), input, () => {
      throw new Error("listener failed");
    });
    const pending = client.send("Browser.getVersion");
    input.write(`${bad}\0`);
    await assert.rejects(pending, /browser closed/);
    await assert.rejects(client.send("x"), /browser closed/);
  }
});

test("an empty cgroup of a killed harness is swept, a fresh one is not", { skip }, () => {
  const path = `${browserCgroupRoots()[0]}/gart-artwork-0123456789ab`;
  mkdirSync(path);
  sweepCgroups();
  assert.ok(existsSync(path));
  sweepCgroups(Date.now() + 11 * 60_000);
  assert.ok(!existsSync(path));
});

test("a refused limit leaves no cgroup behind", { skip }, async () => {
  const groups = () =>
    browserCgroupRoots().flatMap((path) =>
      readdirSync(path).filter((n) => n.startsWith("gart-artwork-")),
    );
  const before = groups();
  const limits = { ...BROWSER_LIMITS, cpuPercent: 0.5 };
  await assert.rejects(runBrowser(fixtureFiles("still"), "embed", limits));
  assert.deepEqual(groups(), before);
});

test("the canary passes in embedded and direct mode", { skip: required ? false : skip }, () => {
  const failed = Object.entries(capability.checks).filter(([, ok]) => !ok);
  assert.deepEqual(failed, []);
  assert.equal(capability.fixtures, "AVAILABLE", browserPath());
});

test("positive control: without the policy the same canary gets through", { skip }, async () => {
  const open = {
    artworkHeaders: {},
    hostHeaders: { "content-type": "text/html" },
    hostPage: HOST_PAGE.replace(/ sandbox="[^"]*" allow=""/, ""),
  };
  const files = fixtureFiles("capabilities");
  const direct = await runBrowser(files, "direct", BROWSER_LIMITS, undefined, open);
  const report = JSON.parse(direct.report ?? "{}") as Record<string, string>;
  const allowed = Object.keys(report).filter((k) => report[k] === "allowed");
  assert.deepEqual(allowed, [
    ...["origin", "localStorage", "cookie", "indexedDB", "fetchSameOrigin", "fetchHost", "image"],
    ...["beacon", "webSocket", "worker", "wasm", "eval", "inlineScript", "childFrame"],
  ]);
  assert.ok(direct.events.workers > 0 && direct.events.downloads > 0);
  const embedded = await runBrowser(
    files,
    "embed",
    { ...BROWSER_LIMITS, wallMs: 6000 },
    undefined,
    open,
  );
  assert.equal(embedded.topNavigated, true);
});

test("a finished fixture gives one stable image and leaves nothing behind", { skip }, async () => {
  const a = await runFixture("still", capability);
  const b = await runFixture("still", capability);
  for (const { receipt } of [a, b])
    assert.deepEqual([receipt.outcome, receipt.clean, receipt.survivors], ["RENDERED", true, 0]);
  assert.equal(a.receipt.screenshotDigest, b.receipt.screenshotDigest);
  assert.ok(verifiesFixture(a, capability));
  assert.equal(verifiesFixture({ ...a }, capability), false);
  assert.ok(a.run?.screenshot);
  a.run.screenshot.fill(0);
  assert.equal(verifiesFixture(a, capability), false);
  assert.equal(a.receipt.evidenceClass, "synthetic");
});

test("a page that never yields or never reports is ended from outside", { skip }, async () => {
  for (const name of ["busy", "silent"] as const) {
    const { receipt, run } = await runFixture(name, capability, { limits: { wallMs: 2500 } });
    assert.deepEqual([receipt.outcome, receipt.clean], ["TIMEOUT", true], name);
    assert.equal(run?.screenshot, null);
  }
});

test("cancelling ends the browser", { skip }, async () => {
  const cancel = AbortSignal.timeout(1000);
  const { receipt } = await runFixture("busy", capability, { cancel });
  assert.deepEqual([receipt.outcome, receipt.clean], ["CANCELLED", true]);
  assert.ok(receipt.wallMs < 10_000);
  // Early cancels race with the launcher, so repeat them.
  for (const ms of [0, 0, 1, 2, 3, 3, 4, 5]) {
    const signal = ms === 0 ? AbortSignal.abort() : AbortSignal.timeout(ms);
    const { receipt: early } = await runFixture("still", capability, { cancel: signal });
    assert.deepEqual([early.outcome, early.clean], ["CANCELLED", true]);
  }
});

test("memory, output and request limits are enforced", { skip }, async () => {
  const memory = await runFixture("memory", capability, { limits: { memoryBytes: 700 << 20 } });
  assert.deepEqual([memory.receipt.outcome, memory.receipt.clean], ["MEMORY_LIMIT", true]);
  assert.equal((await runFixture("largeReport", capability)).receipt.outcome, "OUTPUT_LIMIT");
  const image = await runFixture("still", capability, { limits: { screenshotBytes: 100 } });
  assert.deepEqual([image.receipt.outcome, image.receipt.screenshotDigest], ["OUTPUT_LIMIT", null]);
  const requests = await runFixture("still", capability, { limits: { requests: 1 } });
  assert.equal(requests.receipt.outcome, "REQUEST_LIMIT");
});

test("a missing asset fails inside the page and is counted", { skip }, async () => {
  const { receipt, run } = await runFixture("missingAsset", capability);
  assert.equal(run?.report, '{"asset":"failed"}');
  assert.equal(receipt.events?.refusedRequests, 1);
});

test("a replaced launcher is refused before a fixture starts", { skip }, async () => {
  const before = process.env["GART_CHROMIUM"];
  process.env["GART_CHROMIUM"] = "/bin/false";
  try {
    const { receipt, run } = await runFixture("still", capability);
    assert.deepEqual(
      [receipt.outcome, receipt.reason, receipt.clean, run],
      ["BLOCKED", "BROWSER_LAUNCHER_CHANGED", true, null],
    );
  } finally {
    if (before === undefined) delete process.env["GART_CHROMIUM"];
    else process.env["GART_CHROMIUM"] = before;
  }
});

test("a disposable browser that fails to start cannot produce a render", { skip }, async () => {
  const run = await runBrowser(
    fixtureFiles("still"),
    "direct",
    BROWSER_LIMITS,
    undefined,
    undefined,
    undefined,
    "/bin/false",
  );
  assert.deepEqual(
    [run.outcome, run.screenshot, run.clean, run.survivors],
    ["BROWSER_FAILED", null, true, 0],
  );
});
