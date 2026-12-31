import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { PROFILES, assessProfile, type ProfileRun } from "../src/index.ts";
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

test("normalized existing TAP must include the independently expected nested assertion", async () => {
  const { fromCapturedTap } = await import("../src/collector.ts");
  const { assertionId } = await import("../../../packages/ci-receipts/src/parsers.ts");
  const digest = sha256("captured-bytes");
  const expected = [
    {
      id: "browser.capture.direct",
      assertionIds: [assertionId("tap", ["run", "suite", "direct"])],
    },
  ];
  const emitted = "TAP version 13\n    ok 1 - direct\n    1..1\nok 1 - suite\n1..1\n";
  const absent = emitted.replace("- direct", "- embedded");
  assert.equal(fromCapturedTap(emitted, "run", expected, digest)[0]?.state, "pass");
  assert.equal(fromCapturedTap(absent, "run", expected, digest)[0]?.state, "missing");
});
