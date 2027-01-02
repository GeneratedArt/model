import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assess,
  assertionId,
  collect,
  compareWithGate,
  download,
  fromJsonl,
  parseFoundry,
  parsePlaywright,
  parseStrictJson,
  parseTap,
  readZip,
  CI_ARCHIVE_LIMITS,
  MANIFEST_NAME,
  Redactor,
  Reject,
  ReceiptStore,
  toJsonl,
  type Expectation,
  type Manifest,
  type ProviderRecord,
  type RejectReason,
  type Transport,
} from "../src/index.ts";
import {
  API,
  artifact,
  BLOB,
  chunks,
  deps,
  makeZip,
  provider,
  T0,
  TAP,
  transportFor,
  want,
  type Seen,
} from "./helpers.ts";

const rejects = (reason: RejectReason) => (e: unknown) => {
  assert.ok(e instanceof Reject, String(e));
  assert.equal(e.reason, reason);
  return true;
};
const quarantined = async (
  reason: RejectReason,
  bytes: Buffer,
  opts: { p?: ProviderRecord; w?: Expectation; d?: ReturnType<typeof deps> } = {},
) => {
  const d = opts.d ?? deps(bytes);
  const r = await collect(opts.w ?? want, opts.p ?? provider(bytes), d);
  assert.deepEqual([r.status, (r as { reason?: string }).reason], ["quarantined", reason]);
  assert.equal(d.store.counts().observations, 0);
  assert.equal(d.store.counts().quarantine, 1);
};
const redactor = () => new Redactor();

test("positive path: a valid artifact is recorded and verified against an inventory", async () => {
  const bytes = artifact();
  const d = deps(bytes);
  const r = await collect(want, provider(bytes), d);
  assert.equal(r.status, "recorded");
  const rows = d.store.observations(r.runKey)!;
  const required = ["adds", "subtracts"].map((n) => assertionId("tap", ["unit.tap", n]));
  assert.equal(assess(want, required, rows).verdict, "synthetic-pass");
  assert.equal(compareWithGate("success", "synthetic-pass").agrees, null);
  assert.throws(
    () => assess(want, required, [{ ...rows[0]!, evidenceClass: "observed" }, rows[1]!]),
    rejects("ATTRIBUTION_MISMATCH"),
  );
  assert.deepEqual([rows[0]!.testedSha, rows[0]!.attempt], [want.testedSha, 2]);
});

test("C01 redirects stay on allowed HTTPS hosts and credentials are stripped", async () => {
  const bytes = artifact();
  const log: Seen[] = [];
  await collect(want, provider(bytes), deps(bytes, { transport: transportFor(bytes, log) }));
  assert.deepEqual(
    log.map((l) => l.authorization),
    ["Bearer synthetic", undefined],
  );

  for (const location of [
    "http://blob.synthetic.test/x",
    "https://other.test/x",
    "https://u:p@blob.synthetic.test/x",
    "https://blob.synthetic.test:8443/x",
    "https://blob.synthetic.test.other.test/x",
    "file:///etc/hostname",
    "//other.test/x",
    "",
    "https://[::1]/x",
  ]) {
    const transport: Transport = async () => ({
      status: 302,
      headers: { location },
      body: chunks(Buffer.alloc(0)),
    });
    // An empty Location resolves to the same URL and so ends at the redirect cap.
    await quarantined(location === "" ? "TOO_MANY_REDIRECTS" : "URL_NOT_ALLOWED", bytes, {
      d: deps(bytes, { transport }),
    });
  }
  await quarantined("URL_NOT_ALLOWED", bytes, {
    p: provider(bytes, { artifact: { downloadUrl: `https://${BLOB}/direct` } }),
  });

  // A bounce back to the API host must not restore the credential.
  const seen: (string | undefined)[] = [];
  const bounce: Transport = async (url, init) => {
    seen.push(init.headers["authorization"]);
    const target = new URL(url).hostname === BLOB ? `https://${API}/back` : `https://${BLOB}/x`;
    return { status: 307, headers: { location: target }, body: chunks(Buffer.alloc(0)) };
  };
  await quarantined("TOO_MANY_REDIRECTS", bytes, { d: deps(bytes, { transport: bounce }) });
  assert.deepEqual(seen, ["Bearer synthetic", undefined, undefined, undefined]);
});

test("C02 a digest from the provider is mandatory and must match", async () => {
  const bytes = artifact();
  for (const digest of [
    null,
    "",
    "sha256:",
    `sha1:${"a".repeat(40)}`,
    `sha256:${"A".repeat(64)}`,
  ]) {
    await quarantined("TRUSTED_DIGEST_MISSING", bytes, {
      p: provider(bytes, { artifact: { digest } }),
    });
  }
  // The artifact's own manifest is self-consistent here, which must not help.
  await quarantined("DIGEST_MISMATCH", bytes, {
    p: provider(bytes, { artifact: { digest: `sha256:${"0".repeat(64)}` } }),
  });
});

test("C03 transfers are capped, timed and complete", async () => {
  const bytes = artifact();
  const serve =
    (headers: Record<string, string>, body: AsyncIterable<Uint8Array>): Transport =>
    async () => ({ status: 200, headers, body });
  const opts = { ...deps(bytes).transfer, trustedDigest: provider(bytes).artifact.digest };
  const url = `https://${API}/a`;
  await assert.rejects(
    download(url, serve({ "content-length": "2000000" }, chunks(bytes)), opts),
    rejects("TRANSFER_TOO_LARGE"),
  );
  let sent = 0;
  async function* endless() {
    for (;;) {
      sent += 1000;
      yield Buffer.alloc(1000);
    }
  }
  await assert.rejects(
    download(url, serve({}, endless()), { ...opts, maxBytes: 10_000 }),
    rejects("TRANSFER_TOO_LARGE"),
  );
  assert.ok(sent <= 11_000, "stops reading at the cap");
  await assert.rejects(
    download(
      url,
      serve({ "content-length": String(bytes.length) }, chunks(bytes.subarray(0, 100))),
      opts,
    ),
    rejects("TRANSFER_TRUNCATED"),
  );
  await assert.rejects(
    download(url, serve({}, chunks(bytes.subarray(0, 100))), opts),
    rejects("DIGEST_MISMATCH"),
  );
  await assert.rejects(
    download(url, () => new Promise(() => {}), { ...opts, timeoutMs: 20 }),
    rejects("TRANSFER_TIMEOUT"),
  );
  await quarantined("HTTP_STATUS", bytes, {
    d: deps(bytes, { transport: async () => ({ status: 500, headers: {}, body: chunks(bytes) }) }),
  });
});

test("C04 archives are bounded and paths are safe", () => {
  const ok = { name: "a.txt", data: "hello" };
  const fails = (reason: RejectReason, zip: Buffer, limits = CI_ARCHIVE_LIMITS) => {
    assert.throws(() => readZip(zip, limits), rejects(reason));
  };
  assert.equal(
    readZip(
      makeZip([
        ok,
        { name: "d/", data: "", stored: true, mode: 0o040755 },
        { name: "d/b", data: "x", streamed: true },
      ]),
      CI_ARCHIVE_LIMITS,
    ).size,
    2,
  );
  for (const name of [
    "../x",
    "/x",
    "a/../../x",
    "C:\\x",
    "a\\b",
    "x\u0000",
    ".git/config",
    "a//b",
    "a/./b",
  ])
    fails("ARCHIVE_PATH", makeZip([{ ...ok, name }]));
  fails("ARCHIVE_PATH", makeZip([{ ...ok, mode: 0o120777 }]));
  fails("ARCHIVE_DUPLICATE", makeZip([ok, { ...ok, name: "A.TXT" }]));
  fails(
    "ARCHIVE_DUPLICATE",
    makeZip([
      { ...ok, name: "a" },
      { ...ok, name: "a/b" },
    ]),
  );
  const small = { maxEntries: 2, maxMemberBytes: 100, maxTotalBytes: 150, maxRatio: 10 };
  fails("ARCHIVE_LIMIT", makeZip([ok, { ...ok, name: "b" }, { ...ok, name: "c" }]), small);
  fails("ARCHIVE_LIMIT", makeZip([{ ...ok, data: "x".repeat(101) }]), small);
  fails(
    "ARCHIVE_LIMIT",
    makeZip([
      { name: "a", data: "x".repeat(90) },
      { name: "b", data: "y".repeat(90) },
    ]),
    small,
  );
  fails("ARCHIVE_LIMIT", makeZip([{ ...ok, data: Buffer.alloc(100_000) }]), {
    ...CI_ARCHIVE_LIMITS,
    maxRatio: 10,
  });
  // Declares 10 bytes, expands to far more.
  fails("ARCHIVE_LIMIT", makeZip([{ ...ok, data: Buffer.alloc(50_000), claimSize: 10 }]));
  fails("ARCHIVE_MALFORMED", makeZip([{ ...ok, claimSize: 6 }]));
  fails("ARCHIVE_CRC", makeZip([{ ...ok, crc: 1 }]));
  fails("ARCHIVE_MALFORMED", makeZip([{ ...ok, localName: "b.txt" }]));
  fails("ARCHIVE_MALFORMED", makeZip([ok], { prefix: Buffer.from("junk") }));
  fails("ARCHIVE_MALFORMED", makeZip([ok], { gap: Buffer.from("hidden") }));
  fails("ARCHIVE_MALFORMED", makeZip([ok], { comment: "note" }));
  fails("ARCHIVE_MALFORMED", makeZip([]));
  fails("ARCHIVE_MALFORMED", makeZip([ok]).subarray(0, 60));
  fails("ARCHIVE_UNSUPPORTED", makeZip([{ ...ok, flags: 0x1 }]));
  fails("ARCHIVE_UNSUPPORTED", makeZip([{ ...ok, method: 12 }]));
});

test("C05 text is strict UTF-8 and every schema is closed", async () => {
  await quarantined(
    "BAD_UTF8",
    artifact([
      {
        path: "unit.tap",
        data: Buffer.concat([Buffer.from(TAP), Buffer.from([0xc3, 0x28])]),
        format: "tap",
      },
    ]),
  );
  for (const [text, reason] of [
    ['{"a":1,"a":2}', "DUPLICATE_KEY"],
    [`{"a":1,"\\u0061"${" ".repeat(200)}:2}`, "DUPLICATE_KEY"],
    ['{"a":9007199254740993}', "BAD_JSON"],
    ['{"a":1e999}', "BAD_JSON"],
    [`${"[".repeat(40)}${"]".repeat(40)}`, "BAD_JSON"],
    ["{'a':1}", "BAD_JSON"],
    ['{"__proto__":{}}', "SCHEMA"],
  ] as const) {
    assert.throws(() => parseStrictJson(text), rejects(reason));
  }
  assert.deepEqual(parseStrictJson('{"a":{"a":["a","a"]},"b":"a:"}'), {
    a: { a: ["a", "a"] },
    b: "a:",
  });
  await quarantined("SCHEMA", artifact(undefined, { extra: 1 } as Partial<Manifest>));
  await quarantined(
    "SCHEMA",
    artifact(undefined, { schema: "generatedart.ci-manifest/v2" } as unknown as Partial<Manifest>),
  );

  const bytes = artifact();
  const d = deps(bytes);
  const { runKey } = await collect(want, provider(bytes), d);
  const jsonl = toJsonl(d.store.observations(runKey)!);
  assert.equal(toJsonl(fromJsonl(jsonl)), jsonl);
  assert.throws(() => fromJsonl(jsonl.slice(0, -1)), rejects("SCHEMA"));
  assert.throws(
    () => fromJsonl(jsonl.replace('"outcome":"pass"', '"outcome":"ok"')),
    rejects("SCHEMA"),
  );
  assert.throws(
    () => fromJsonl(jsonl.replace('{"schema"', '{"note":"x","schema"')),
    rejects("SCHEMA"),
  );
});

test("C06 sensitive text is redacted before anything is stored", async () => {
  const marker = "SYNTHETIC-SENSITIVE-MARKER";
  const fakes = [
    `ghp_${"A1".repeat(18)}`,
    `Bearer ${"z9".repeat(12)}`,
    "person@example.test",
    `PINATA_JWT=${"q".repeat(20)}`,
    "https://user:hunter22@host.test/x",
  ];
  const tap = `TAP version 13\nok 1 - ${marker}\n${fakes.map((f, i) => `ok ${i + 2} - case${i} ${f}`).join("\n")}\n1..${fakes.length + 1}\n`;
  const bytes = artifact([{ path: "unit.tap", data: tap, format: "tap" }]);
  const d = deps(bytes, { redactor: new Redactor([marker]) });
  const r = await collect(want, provider(bytes), d);
  assert.equal(r.status, "recorded");
  const stored = d.store.dump();
  for (const secret of [marker, "A1A1A1", "z9z9z9", "person@", "qqqq", "hunter22"])
    assert.ok(!stored.includes(secret), secret);
  assert.ok(d.redactor.count >= 6);
  // A secret straddling the length limit must not leave its first half behind.
  assert.ok(!new Redactor([marker]).text(`${"x".repeat(490)}${marker}`).includes("SYNTH"));
  assert.equal(new Redactor().text("x".repeat(9999)).length, 500);
  // Escaped JSON is decoded before it is checked.
  const escaped = parseFoundry(
    '{"t.sol:T":{"test_results":{"SYNTHETIC-\\u0053ENSITIVE-MARKER()":{"status":"Success"}}}}',
    "",
    new Redactor([marker]),
  );
  assert.ok(!JSON.stringify(escaped).includes("MARKER"));
});

test("C07 rows and checkpoint commit together or not at all", async () => {
  const bytes = artifact();
  const d = deps(bytes);
  d.store.beforeCheckpoint = () => {
    throw new Error("synthetic crash");
  };
  const failed = await collect(want, provider(bytes), d);
  assert.equal(failed.status, "unavailable");
  assert.deepEqual(d.store.counts(), { observations: 0, checkpoints: 0, quarantine: 0 });
  d.store.beforeCheckpoint = undefined;
  assert.equal((await collect(want, provider(bytes), d)).status, "recorded");
  assert.equal((await collect(want, provider(bytes), d)).status, "duplicate");
  assert.deepEqual(d.store.counts(), { observations: 2, checkpoints: 1, quarantine: 0 });
});

test("C08 repository, commit, workflow, run and attempt must all match", async () => {
  const bytes = artifact();
  const mismatch: [RejectReason, Parameters<typeof provider>[1]][] = [
    ["ATTRIBUTION_MISMATCH", { run: { id: 1002 } }],
    ["ATTRIBUTION_MISMATCH", { run: { repository: "synthetic/fork" } }],
    ["ATTRIBUTION_MISMATCH", { run: { repositoryId: 8 } }],
    ["ATTRIBUTION_MISMATCH", { run: { workflowPath: ".github/workflows/other.yml" } }],
    ["ATTRIBUTION_MISMATCH", { run: { headSha: "e".repeat(40) } }],
    ["ATTRIBUTION_MISMATCH", { artifact: { headSha: "e".repeat(40) } }],
    ["ATTRIBUTION_MISMATCH", { artifact: { runId: 1002 } }],
    ["ATTRIBUTION_MISMATCH", { artifact: { name: "other" } }],
    ["ATTEMPT_STALE", { run: { latestAttempt: 3 } }],
    ["ATTEMPT_STALE", { run: { attempt: 1 } }],
    ["RUN_NOT_COMPLETE", { run: { status: "in_progress" } }],
    ["ARTIFACT_EXPIRED", { artifact: { expired: true } }],
    ["ATTEMPT_UNPROVEN", { artifact: { createdAt: T0 - 1 } }],
    ["SCHEMA", { run: { extra: 1 } as object }],
  ];
  for (const [reason, over] of mismatch)
    await quarantined(reason, bytes, { p: provider(bytes, over) });
  // Provider metadata is right but the bytes come from the first attempt.
  await quarantined("ATTEMPT_STALE", artifact(undefined, { attempt: 1 }));
  for (const over of [
    { job: "lint" },
    { testedSha: want.headSha },
    { runId: 1 },
    { repository: "x/y" },
    { advisory: true },
  ])
    await quarantined("ATTRIBUTION_MISMATCH", artifact(undefined, over));
});

test("C09 a collector outage or quarantine cannot change the CI result", async () => {
  const bytes = artifact();
  const down: Transport = async () => {
    throw new TypeError("synthetic outage");
  };
  const d = deps(bytes, { transport: down });
  const r = await collect(want, provider(bytes), d);
  assert.equal(r.status, "unavailable");
  const sidecar = assess(
    want,
    [assertionId("tap", ["unit.tap", "adds"])],
    d.store.observations(r.runKey),
  ).verdict;
  assert.equal(sidecar, "not-proven");
  for (const gate of ["success", "failure", "cancelled", null] as const) {
    assert.deepEqual(compareWithGate(gate, sidecar), { gate, sidecar, agrees: null });
  }
  // Disagreement is shown, and the gate is still passed through as it was.
  assert.deepEqual(compareWithGate("success", "fail"), {
    gate: "success",
    sidecar: "fail",
    agrees: false,
  });
  const closed = deps(bytes);
  closed.store.close();
  assert.equal((await collect(want, provider(bytes), closed)).status, "unavailable");
});

test("C10 repeated ids and conflicting redeliveries are quarantined", async () => {
  await quarantined(
    "DUPLICATE_ASSERTION",
    artifact([
      {
        path: "unit.tap",
        data: "TAP version 13\nok 1 - same\nnot ok 2 - same\n1..2\n",
        format: "tap",
      },
    ]),
  );
  assert.throws(
    () => parseTap("TAP version 13\nok 1 - same\nok 2 - same\n1..2\n", "u", redactor()),
    rejects("DUPLICATE_ASSERTION"),
  );
  const first = artifact();
  const second = artifact([
    { path: "unit.tap", data: TAP.replace("ok 2", "not ok 2"), format: "tap" },
  ]);
  const store = new ReceiptStore(":memory:");
  const { runKey } = await collect(want, provider(first), deps(first, { store }));
  const r = await collect(want, provider(second), deps(second, { store }));
  assert.deepEqual([r.status, (r as { reason: string }).reason], ["quarantined", "CONFLICT"]);
  assert.equal(store.observations(runKey), null, "neither version is usable once they disagree");
  // Ids do not depend on order, numbering or timing.
  const ids = (t: string) =>
    parseTap(t, "unit.tap", redactor())
      .assertions.map((a) => a.id)
      .sort();
  assert.deepEqual(
    ids(TAP),
    ids("TAP version 13\nok 1 - subtracts\n  ---\n  duration_ms: 9\n  ...\nok 2 - adds\n1..2\n"),
  );
});

test("C11 missing, skipped, todo, flaky and cut-off tests never count as passes", async () => {
  const outcomes = (t: string) => {
    const r = parseTap(t, "u", redactor());
    return [r.complete, ...r.assertions.map((a) => a.outcome)];
  };
  assert.deepEqual(
    outcomes(
      "TAP version 13\nok 1 - a # SKIP later\nnot ok 2 - b # TODO\nok 3 - c # TODO\nnot ok 4 - d\n1..4\n",
    ),
    [true, "skip", "advisory", "advisory", "fail"],
  );
  assert.deepEqual(outcomes("TAP version 13\n1..3\nok 1 - a\nok 2 - b\n"), [false, "pass", "pass"]);
  assert.deepEqual(outcomes("TAP version 13\nok 1 - a\nBail out! no db\n"), [false, "pass"]);
  assert.deepEqual(outcomes("TAP version 13\n1..0\n"), [false]);
  assert.deepEqual(outcomes("TAP version 13\n    ok 1 - inner\n    1..1\nok 1 - outer\n1..1\n"), [
    true,
    "pass",
    "pass",
  ]);
  assert.deepEqual(outcomes("TAP version 13\n    ok 1 - inner\n    1..2\nok 1 - outer\n1..1\n"), [
    false,
    "incomplete",
    "pass",
  ]);
  assert.throws(
    () =>
      parseTap(
        "TAP version 13\n    not ok 1 - inner\n    1..1\nok 1 - outer\n1..1\n",
        "u",
        redactor(),
      ),
    rejects("PARSE"),
  );
  assert.throws(() => parseTap("ok 1 - no header\n1..1\n", "u", redactor()), rejects("PARSE"));

  const cut = artifact([
    { path: "unit.tap", data: "TAP version 13\n1..2\nok 1 - adds\n", format: "tap" },
  ]);
  const d = deps(cut);
  const { runKey } = await collect(want, provider(cut), d);
  const required = ["adds", "subtracts"].map((n) => assertionId("tap", ["unit.tap", n]));
  const a = assess(want, required, d.store.observations(runKey));
  assert.equal(a.verdict, "not-proven");
  assert.deepEqual([a.byOutcome.incomplete, a.byOutcome.missing, a.byOutcome.pass], [1, 1, 0]);
  assert.equal(assess(want, [], []).verdict, "not-proven", "an empty inventory proves nothing");

  const f = parseFoundry(
    JSON.stringify({
      "test/A.t.sol:A": {
        duration: "1ms",
        test_results: {
          "testA()": { status: "Success" },
          "testB()": { status: "Failure", reason: "x" },
          "testC()": { status: "Skipped" },
        },
      },
    }),
    "",
    redactor(),
  );
  assert.deepEqual(
    f.assertions.map((x) => x.outcome),
    ["pass", "fail", "skip"],
  );
  assert.equal(parseFoundry("{}", "", redactor()).complete, false);
  assert.throws(
    () => parseFoundry('{"a":{"test_results":{"t()":{"status":"Maybe"}}}}', "", redactor()),
    rejects("PARSE"),
  );

  const t = (status: string, last: string | null, expectedStatus = "passed") => ({
    projectName: "chromium",
    status,
    expectedStatus,
    results: last ? [{ status: last }] : [],
  });
  const spec = (title: string, x: object) => ({ title, tests: [x] });
  const report = {
    errors: [],
    suites: [
      {
        title: "a.spec.ts",
        specs: [
          spec("ok", t("expected", "passed")),
          spec("bad", t("unexpected", "timedOut")),
          spec("flaky", t("flaky", "passed")),
          spec("skipped", t("skipped", "skipped")),
          spec("known bug", t("expected", "failed", "failed")),
          spec("cut", t("unexpected", "interrupted")),
          spec("never ran", t("expected", null)),
        ],
      },
    ],
  };
  const p = parsePlaywright(JSON.stringify(report), "", redactor());
  assert.deepEqual(
    p.assertions.map((x) => x.outcome),
    ["pass", "fail", "advisory", "skip", "advisory", "incomplete", "incomplete"],
  );
  assert.equal(p.complete, false);

  // An advisory job never supplies a pass, or a failure, to a gate.
  const adv = artifact(undefined, { advisory: true });
  const ad = deps(adv);
  const got = await collect({ ...want, advisory: true }, provider(adv), ad);
  assert.equal(assess(want, required, ad.store.observations(got.runKey)).byOutcome.advisory, 2);
});

test("C12 evidence is bound to the exact patch and to the fixture's meaning", async () => {
  await quarantined(
    "PATCH_MISMATCH",
    artifact(undefined, { patchDigest: `sha256:${"0".repeat(64)}` }),
  );
  await quarantined(
    "ORACLE_MISMATCH",
    artifact(undefined, { oracleDigest: `sha256:${"0".repeat(64)}` }),
  );
  const bytes = artifact();
  await quarantined("PRODUCER_BINDING_MISMATCH", bytes, {
    w: { ...want, patchDigest: `sha256:${"1".repeat(64)}` },
  });
  await quarantined(
    "MEMBER_MISMATCH",
    artifact(undefined, {
      members: [{ path: "unit.tap", bytes: 1, sha256: `sha256:${"0".repeat(64)}`, format: "tap" }],
    }),
  );
  await quarantined("MEMBER_MISMATCH", artifact(undefined, { members: [] }));
  // A file the manifest does not mention.
  const { members, ...rest } = JSON.parse(
    readZip(artifact(), CI_ARCHIVE_LIMITS).get(MANIFEST_NAME)!.toString(),
  ) as Manifest;
  await quarantined(
    "MEMBER_MISMATCH",
    makeZip([
      { name: MANIFEST_NAME, data: JSON.stringify({ ...rest, members }) },
      { name: "unit.tap", data: TAP },
      { name: "extra.txt", data: "x" },
    ]),
  );
  await quarantined("MANIFEST_MISSING", makeZip([{ name: "unit.tap", data: TAP }]));
});

/** Regressions from the independent review of an earlier revision. */
test("a TAP directive counts wherever the name is empty or the word is longer", () => {
  const outcome = (line: string) =>
    parseTap(`TAP version 13\n${line}\n1..1\n`, "m", redactor()).assertions[0]?.outcome;
  for (const line of ["ok 1 - a # Skipped: x", "ok 1 - a # SKIPPED", "ok 1 a # skip"])
    assert.equal(outcome(line), "skip", line);
  assert.equal(outcome("ok 1 - a # TODO later"), "advisory");
  assert.equal(outcome("ok 1 - issue \\# skip is a word"), "pass");
  for (const line of ["ok 1 # SKIP no network", "ok 1 - # SKIP x", "ok # skip x", "ok 1 # TODO"])
    assert.throws(() => outcome(line), rejects("PARSE"), line);
});

test("a verdict refuses repeated assertions and rows from another run", async () => {
  const bytes = artifact();
  const d = deps(bytes);
  const got = await collect(want, provider(bytes), d);
  const rows = d.store.observations(got.runKey) ?? [];
  const required = rows.map((r) => r.assertionId);
  const failing = rows.map((r) => ({ ...r, outcome: "fail" as const }));
  assert.throws(
    () => assess(want, required, [...failing, ...rows]),
    rejects("DUPLICATE_ASSERTION"),
  );
  assert.throws(() => fromJsonl(toJsonl([...failing, ...rows])), rejects("DUPLICATE_ASSERTION"));
  for (const over of [
    { attempt: 1 },
    { testedSha: "e".repeat(40) },
    { runId: 9 },
    { job: "x" },
    { repository: "x/y" },
    { workflowPath: "x" },
    { patchDigest: want.oracleDigest },
    { oracleDigest: want.patchDigest },
  ])
    assert.throws(
      () => assess({ ...want, ...over }, required, rows),
      rejects("ATTRIBUTION_MISMATCH"),
      JSON.stringify(over),
    );
  const [first, second] = rows;
  assert.ok(first && second);
  assert.throws(
    () => assess(want, required, [first, { ...second, artifactDigest: want.patchDigest }]),
    rejects("ATTRIBUTION_MISMATCH"),
  );
});

test("a second artifact with other bytes disputes the first, even when it cannot be parsed", async () => {
  const good = artifact();
  const bad = artifact([{ path: "unit.tap", data: "not TAP", format: "tap" }]);
  const d = deps(good);
  const got = await collect(want, provider(good), d);
  // An artifact that the provider does not attribute to this run changes nothing.
  await collect(want, provider(bad, { run: { headSha: "f".repeat(40) } }), d);
  assert.equal(d.store.isDisputed(got.runKey), false);
  await collect(want, provider(good, { artifact: { digest: null } }), d);
  assert.equal(d.store.isDisputed(got.runKey), false);
  const second = await collect(want, provider(bad), { ...d, transport: transportFor(bad) });
  assert.equal(second.status, "quarantined");
  assert.equal(d.store.isDisputed(got.runKey), true);
  assert.equal(d.store.observations(got.runKey), null);
  // Nor is a good artifact reported as recorded when a bad one came first.
  const later = deps(bad);
  await collect(want, provider(bad), later);
  const r = await collect(want, provider(good), { ...later, transport: transportFor(good) });
  assert.deepEqual([r.status, (r as { reason: string }).reason], ["quarantined", "CONFLICT"]);
});

test("a stored row that was edited is not evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gart-ci-"));
  try {
    const bytes = artifact();
    const file = join(dir, "r.db");
    const d = deps(bytes, { store: new ReceiptStore(file) });
    const got = await collect(want, provider(bytes), d);
    assert.equal(d.store.observations(got.runKey)?.length, 2);
    const db = new DatabaseSync(file);
    db.exec(`UPDATE observations SET body = replace(body, '"pass"', '"fail"')`);
    db.close();
    assert.equal(d.store.observations(got.runKey), null);
    d.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("credentials next to an underscore or split by an invisible character are redacted", () => {
  const letters = "abcdefghijklmnopqrstuvwxyz0123456789";
  const gh = ["g", "hp_"].join("");
  for (const text of [
    `test_${gh}${letters}()`,
    `fuzz_${["AK", "IA"].join("")}ABCDEFGHIJKLMNOP`,
    `${gh}\u0001${letters}`,
    `${gh.slice(0, 2)}\u200b${gh.slice(2)}${letters}`,
    `x_${["np", "m_"].join("")}${letters}`,
    `x_${["xo", "xb-"].join("")}123456-${letters}`,
    `Authorization: token ${letters}`,
    `test_${["s", "k_live_"].join("")}${letters}`,
  ]) {
    const out = redactor().text(text);
    assert.ok(!/bcdefgh/i.test(out), JSON.stringify(text));
    assert.match(out, /\[redacted:/);
  }
  assert.equal(redactor().text("transfers_token_to_owner"), "transfers_token_to_owner");
});

test("damaged reports are quarantined and never look like an outage", async () => {
  for (const specs of ["{}", "5", "null"])
    await quarantined(
      "PARSE",
      artifact([
        {
          path: "p.json",
          data: `{"errors":[],"suites":[{"title":"a","specs":${specs}}]}`,
          format: "playwright",
        },
      ]),
    );
  assert.throws(() => parseStrictJson(`"${"\\n".repeat(7_000_000)}"`), rejects("BAD_JSON"));
});

test("numbers that would change are refused, and equal spellings are not", () => {
  for (const n of ["1001.00000000000000001", "0.1000000000000000055", "1e-400", "9007199254740993"])
    assert.throws(() => parseStrictJson(n), rejects("BAD_JSON"), n);
  for (const n of ["1.50", "15e-1", "0.0", "-0", "1e3", "0.001", "1e21", "5e-324", "100"])
    assert.equal(parseStrictJson(n), Number(n), n);
});

test("an archive cannot carry a second name for a member", () => {
  const unicodePath = Buffer.from([0x75, 0x70, 2, 0, 1, 0]);
  const zip = (e: { extra?: Buffer; flags?: number; name?: string }) =>
    makeZip([{ name: "a.txt", data: "x", ...e }]);
  const read = (b: Buffer) => readZip(b, CI_ARCHIVE_LIMITS);
  assert.throws(() => read(zip({ extra: unicodePath })), rejects("ARCHIVE_PATH"));
  assert.throws(() => read(zip({ name: "é.txt", flags: 0 })), rejects("ARCHIVE_PATH"));
  assert.throws(
    () => read(zip({ extra: Buffer.from([1, 0, 9, 0]) })),
    rejects("ARCHIVE_MALFORMED"),
  );
  assert.throws(() => read(zip({ extra: Buffer.from([1]) })), rejects("ARCHIVE_MALFORMED"));
  assert.equal(read(zip({ extra: Buffer.from([0x55, 0x54, 1, 0, 0]) })).size, 1);
  assert.equal(read(zip({ name: "é.txt" })).size, 1);
});

test("a gate without a success or a failure is not compared", () => {
  for (const gate of ["skipped", "cancelled", "neutral", null])
    assert.equal(compareWithGate(gate, "fail").agrees, null);
  assert.equal(compareWithGate("failure", "fail").agrees, true);
});

test("every spelling of a TAP directive is honoured", () => {
  const outcomes = (line: string) =>
    parseTap(`TAP version 13\n${line}\n1..1\n`, "t", new Redactor()).assertions.map(
      (a) => a.outcome,
    );
  for (const line of [
    "dir\\\\# SKIP",
    "render # SKIP x",
    "render# SKIP",
    "render # Skipped: x",
    "render #skip",
  ])
    assert.deepEqual(outcomes(`ok 1 - ${line}`), ["skip"], line);
  assert.deepEqual(outcomes("ok 1 - render# TODO"), ["advisory"]);
  assert.deepEqual(
    outcomes("ok 1 - render \\# SKIP"),
    ["pass"],
    "an escaped # is part of the name",
  );
  const parent = (children: string, plan: string) =>
    outcomes(`${children}    ${plan}\nok 1 - parent`)[0];
  assert.equal(parent("    ok 1 - a # SKIP\n    ok 2 - b # SKIP\n", "1..2"), "skip");
  assert.equal(parent("    ok 1 - a # SKIP\n    ok 2 - b # TODO\n", "1..2"), "advisory");
  assert.equal(parent("    ok 1 - a # SKIP\n    ok 2 - b\n", "1..2"), "pass");
  assert.equal(parent("", "1..0"), "skip");
  const suite = (name: string, pad = "") =>
    `${pad}ok 1 - ${name}\n${pad}  ---\n${pad}  duration_ms: 1\n${pad}  type: 'suite'\n${pad}  ...\n`;
  assert.deepEqual(outcomes(suite("none").trimEnd()), ["skip"]);
  assert.equal(parent(suite("inner", "    "), "1..1"), "skip");
  // As Node prints it: the innermost result first.
  const inner = "            ok 1 - d\n            1..1\n";
  const deep = `${inner}${suite("c", "        ")}        1..1\n${suite("b", "    ")}    1..1\n${suite("a").trimEnd()}`;
  assert.deepEqual(outcomes(deep), ["pass", "pass", "pass", "pass"]);
  assert.throws(() => outcomes(`${inner}ok 1 - a`), rejects("PARSE"), "levels are missing");
  for (const line of ["# SKIP x", "- # SKIP x", "# TODO", "-# skip"])
    assert.throws(() => outcomes(`ok 1 ${line}`), Reject, line);
});

test("hostile names cannot make redaction slow", () => {
  const redact = new Redactor();
  for (const unit of [
    "a-",
    "a.",
    "eyJ",
    "eyJaaaaaaaa.",
    "token",
    "a+",
    "://",
    "a://",
    "bearer ",
    "authorization",
    "sk-",
    "-----BEGIN ",
    "x@",
    "a@a.",
  ]) {
    const text = unit.repeat(Math.ceil(200_000 / unit.length));
    // Processor time, because other tests run beside this one.
    const started = process.cpuUsage();
    redact.text(text);
    const ms = process.cpuUsage(started).user / 1000;
    assert.ok(ms < 1500, `${unit} took ${Math.round(ms)} ms`);
  }
  assert.throws(
    () => parseTap(`TAP version 13\nok 1 - ${"a-".repeat(5000)}\n1..1\n`, "t", redact),
    Reject,
  );
});

test("other invisible characters and longer secrets are redacted", () => {
  const letters = "abcdefghijklmnopqrstuvwxyz0123456789";
  const gh = ["g", "hp_"].join("");
  for (const c of [
    "\u034f",
    "\ufe0f",
    "\u180e",
    "\u061c",
    "\u3164",
    "\u{e0001}",
    "\u2028",
    "\u00ad",
  ]) {
    const out = redactor().text(`${gh}abcdefgh${c}${letters}`);
    assert.ok(!out.includes("abcdefgh"), JSON.stringify(c));
  }
  for (const text of [
    'password="correct horse battery staple"',
    "passwd: 'correct horse battery staple'",
    "mnemonic: correct horse battery staple",
    "seed phrase = correct horse battery staple",
    'Authorization: Digest username="u", response="horse battery staple"',
  ])
    assert.ok(!/horse|staple/.test(redactor().text(text)), text);
});

test("numbers that nobody reads do not cost a whole report", () => {
  const text =
    '{"a:B":{"test_results":{"t()":{"status":"Success","gas":18446744073709551615,"x":0.10000000000000001}}}}';
  assert.equal(parseFoundry(text, "", redactor()).assertions[0]?.outcome, "pass");
  assert.throws(() => parseStrictJson(text), rejects("BAD_JSON"));
  assert.deepEqual(parseStrictJson("[18446744073709551615, 1.5, 1e999]", { odd: "text" }), [
    "18446744073709551615",
    1.5,
    "1e999",
  ]);
});

test("contradicting metadata disputes evidence, also when nothing can be downloaded", async () => {
  const good = artifact();
  const other = `sha256:${"7".repeat(64)}`;
  const start = async () => {
    const d = deps(good);
    return { d, runKey: (await collect(want, provider(good), d)).runKey };
  };
  const down = () => Promise.reject(new Error("synthetic outage"));
  const cases: [string, Parameters<typeof provider>[1], boolean][] = [
    ["other bytes", { artifact: { digest: other } }, true],
    ["other bytes in capitals", { artifact: { digest: `sha256:${"AB".repeat(32)}` } }, true],
    ["other bytes, expired", { artifact: { digest: other, expired: true } }, true],
    ["same bytes, expired", { artifact: { expired: true } }, false],
    [
      "other bytes, expired, other attempt",
      { artifact: { digest: other, expired: true, createdAt: 1 } },
      false,
    ],
    ["same bytes, outage", {}, false],
    ["other run", { artifact: { digest: other, runId: 1002 } }, false],
  ];
  for (const [name, over, disputed] of cases) {
    const { d, runKey } = await start();
    await collect(want, provider(good, over), { ...d, transport: down });
    assert.equal(d.store.isDisputed(runKey), disputed, name);
  }
  // A new marker changes the reading and not the evidence.
  const { d, runKey } = await start();
  const again = await collect(want, provider(good), {
    ...d,
    redactor: new Redactor(["subtracts"]),
  });
  assert.deepEqual(
    [again.status, (again as { reason: string }).reason],
    ["quarantined", "CONTENT_DIFFERS"],
  );
  assert.equal(d.store.observations(runKey)?.length, 2);
});

test("evidence from another artifact of the same job is not accepted", async () => {
  const bytes = artifact();
  const d = deps(bytes);
  const rows = d.store.observations((await collect(want, provider(bytes), d)).runKey) ?? [];
  const other = rows.map((r) => ({ ...r, artifactName: "other" }));
  assert.throws(
    () =>
      assess(
        want,
        rows.map((r) => r.assertionId),
        other,
      ),
    rejects("ATTRIBUTION_MISMATCH"),
  );
});

test("a store from another version is refused when it opens", () => {
  const dir = mkdtempSync(join(tmpdir(), "gart-ci-"));
  try {
    const file = join(dir, "old.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE quarantine (run_key TEXT)");
    db.close();
    assert.throws(() => new ReceiptStore(file), /another version/);
    new ReceiptStore(join(dir, "new.db")).close();
    new ReceiptStore(join(dir, "new.db")).close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an archive cannot vouch for the job, checkout, patch, or oracle", async () => {
  const clean = artifact();
  const got = provider(clean);
  const binding = got.binding!;
  const { binding: _, ...without } = got;
  const noDownload = () => Promise.reject(new Error("download must not begin"));
  await quarantined("PRODUCER_BINDING_MISSING", clean, {
    p: without,
    d: deps(clean, { transport: noDownload }),
  });
  const sha = "f".repeat(40);
  const digest = `sha256:${"f".repeat(64)}`;
  for (const [manifest, source] of [
    [{ job: "other" }, { job: "other" }],
    [{}, { jobId: binding.jobId + 1 }],
    [{ testedSha: sha }, { testedSha: sha }],
    [{ patchDigest: digest }, { patchDigest: digest }],
    [{ oracleDigest: digest }, { oracleDigest: digest }],
    [{ attempt: 1 }, { attempt: 1 }],
    [{}, { artifactId: binding.artifactId + 1 }],
  ] as const) {
    const bytes = artifact(undefined, manifest);
    const envelope = provider(bytes);
    await quarantined("PRODUCER_BINDING_MISMATCH", bytes, {
      p: { ...envelope, binding: { ...envelope.binding!, ...source } },
      d: deps(bytes, { transport: noDownload }),
    });
  }
});
