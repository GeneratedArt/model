import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { PROFILES, assessProfile, assessRuntimePortfolio, type ProfileRun } from "../src/index.ts";
import { author, identity, memory, reviewer } from "../../protocol/test/support.ts";

test("green portable CI and synthetic runtime receipts confer no observed qualification", () => {
  const store = memory();
  const fixture = sha256("fixture"),
    cohort = sha256("cohort"),
    capability = sha256("capability");
  const request = {
    profile: "portable" as const,
    identity,
    reviewer,
    fixture,
    cohort,
    capability,
    platform: "linux-x64",
  };
  const artifact = store.add({ receipt: "fixture only" });
  const row: ProfileRun = {
    ...request,
    author,
    schema: "generatedart.profile-run/v1",
    evidenceClass: "synthetic",
    exitCode: 0,
    checks: [{ id: "ts.workspace", state: "pass", artifact, reason: null }],
  };
  const portable = assessProfile({ ...request, attempts: [store.add(row)] }, store);
  assert.equal(portable.status, "fixture-pass");
  const portfolio = assessRuntimePortfolio(
    identity,
    [{ ...request, attempts: [store.add(row)] }],
    store,
  );
  assert.equal(portfolio.promotionAuthorized, false);
  assert.deepEqual(
    portfolio.rows.map(({ status }) => status),
    ["fixture-pass", ...Array.from({ length: 6 }, () => "missing")],
  );
  assert.throws(
    () =>
      assessRuntimePortfolio(
        identity,
        [{ ...request, attempts: [], identity: { ...identity, tree: "e".repeat(40) } }],
        store,
      ),
    /invalid-runtime-portfolio/,
  );
  for (const profile of ["native", "gpu", "vm", "container", "cloud-readonly"] as const) {
    const blocked = assessProfile({ ...request, profile, attempts: [null] }, store);
    assert.equal(blocked.status, "incomplete");
  }
});

test("lack of nested direct capture, skips, flakes and false receipts stay visible", () => {
  const store = memory();
  const request = {
    profile: "vm" as const,
    identity,
    reviewer,
    fixture: sha256("src"),
    cohort: sha256("cohort"),
    capability: sha256("engine"),
    platform: "linux",
  };
  const artifact = store.add({ implementation: "finite fixture" });
  const row: ProfileRun = {
    ...request,
    author,
    schema: "generatedart.profile-run/v1",
    evidenceClass: "synthetic",
    exitCode: 0,
    checks: PROFILES.vm.map((id) => ({ id, state: "pass", artifact, reason: null })),
  };
  const reports = [
    { ...row, checks: row.checks.filter(({ id }) => id !== "browser.capture.direct") },
    {
      ...row,
      checks: row.checks.map((check) =>
        check.id === "browser.vm"
          ? { ...check, state: "skipped" as const, reason: "vm-unavailable", artifact: null }
          : check,
      ),
    },
    { ...row, exitCode: 1 },
  ];
  for (const negative of reports)
    assert.equal(
      assessProfile({ ...request, attempts: [store.add(negative), store.add(row)] }, store).status,
      "incomplete",
    );
  const forged = store.add(row);
  store.values.set(forged, { ...row, evidenceClass: "observed" });
  assert.equal(assessProfile({ ...request, attempts: [forged] }, store).status, "blocked");
  const same = store.add({ ...row, author: reviewer });
  assert.equal(assessProfile({ ...request, attempts: [same] }, store).status, "blocked");
});

test("captured TAP binds bytes and preserves missing children beside unrelated failures", async () => {
  const { fromCapturedTap, tapCaptureRecord } = await import("../src/collector.ts");
  const { assertionId } = await import("../../../packages/ci-receipts/src/parsers.ts");
  const store = memory();
  const expected = [
    {
      id: "browser.capture.direct",
      assertionIds: [assertionId("tap", ["run", "suite", "direct"])],
    },
  ];
  const emitted = "TAP version 13\n    ok 1 - direct\n    1..1\nok 1 - suite\n1..1\n";
  const absent = emitted.replace("- direct", "- embedded");
  const errored = absent.replace(/1\.\.1\n$/, "not ok 2 - unrelated\n1..2\n");
  const captured = store.add(tapCaptureRecord(emitted));
  const direct = expected[0];
  assert.ok(direct);
  assert.equal(fromCapturedTap(emitted, "run", expected, captured)[0]?.state, "pass");
  assert.throws(
    () =>
      fromCapturedTap(
        emitted,
        "run",
        [...expected, { ...direct, id: "browser.capture.embedded" }],
        captured,
      ),
    /overlapping-assertion-plan/,
  );
  assert.throws(
    () => fromCapturedTap(absent, "run", expected, captured),
    /capture-digest-mismatch/,
  );
  const mapped = fromCapturedTap(errored, "run", expected, store.add(tapCaptureRecord(errored)));
  assert.deepEqual(
    mapped.map(({ state }) => state),
    ["missing", "fail"],
  );
});
