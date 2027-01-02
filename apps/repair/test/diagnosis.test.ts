import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { diagnoseCiFailure, type DiagnosisHost, type JobIdentity } from "../src/diagnosis.ts";

const job: JobIdentity = {
  repository: "GeneratedArt/model",
  testedSha: "1".repeat(40),
  workflow: ".github/workflows/ci.yml",
  runId: 11,
  attempt: 2,
  jobId: 12,
};
const log = Buffer.from(
  "token fixture-private-marker\nnot ok 3 - artwork render differs\n" +
    "    at verify (labs/fixture/renderer.ts:17:7)\n at guess (apps/unknown.ts:11:2)\n",
);
const host: DiagnosisHost = {
  resolveJob: () =>
    Promise.resolve({
      identity: job,
      conclusion: "failure",
      digest: sha256(log),
      evidenceClass: "synthetic",
    }),
  readLog: () => Promise.resolve(log),
  hasSource: ({ testedSha }, path, line) =>
    testedSha === job.testedSha && path === "labs/fixture/renderer.ts" && line === 17,
};
test("classifies an exact failing attempt and emits only validated source spans", async () => {
  const result = await diagnoseCiFailure(job, host);
  assert.equal(result.status, "diagnosed");
  assert.equal(result.kind, "regression");
  assert.deepEqual(result.frames, [{ path: "labs/fixture/renderer.ts", line: 17 }]);
  assert.doesNotMatch(JSON.stringify(result), /private-marker|artwork render differs|unknown\.ts/u);
  assert.equal(result.attribution, "independently-bound-log");
});
test("refuses a stale job before reading log bytes and refuses changed or oversized logs", async () => {
  const readLog = () => Promise.reject(new Error("a stale job should never read logs"));
  assert.deepEqual(await diagnoseCiFailure({ ...job, attempt: 1 }, { ...host, readLog }), {
    status: "unavailable",
    reason: "attempt-unbound",
  });
  assert.deepEqual(
    await diagnoseCiFailure(job, {
      ...host,
      readLog: () => Promise.resolve(Buffer.from("different")),
    }),
    { status: "unavailable", reason: "log-digest-mismatch" },
  );
  assert.deepEqual(
    await diagnoseCiFailure(job, { ...host, readLog: () => Promise.resolve(Buffer.alloc(131073)) }),
    { status: "unavailable", reason: "log-unavailable" },
  );
});
