import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { approveBrief } from "../../../native/contracts/src/artist-brief/brief.ts";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import { loadLibrary } from "../../../knowledge/creative/src/index.ts";
import type {
  HostSnapshot,
  TargetRequest,
} from "../../../knowledge/creative-runtimes/src/profiles.ts";
import { planTechnique } from "../src/integration.ts";
import { historicalEvidence } from "../src/history.ts";

const host: HostSnapshot = {
  id: "synthetic-catalogue-host",
  offline: true,
  availableMiB: 512,
  hosts: ["browser"],
  devices: ["cpu"],
  installed: ["typed-svg"],
  qualified: [],
  licenseApproved: ["typed-svg"],
  evidence: [],
};
const request: TargetRequest = {
  outputs: ["svg"],
  effects: ["geometry"],
  requiredLanguage: "typescript",
  preferredLanguage: null,
  requiredHost: "browser",
  requireOffline: true,
  minimumStage: "documented",
  allowSynthetic: false,
  workload: "synthetic-study",
  maxLatencyP95Ms: null,
};
const library = loadLibrary();

test("confirmed concept locks survive language selection while unreviewed methods stay out", () => {
  const approved = approveBrief(parseBrief("Keep the centre fixed.", "en"), 1);
  const result = planTechnique(approved, request, host, library);
  assert.deepEqual(result.locks, [{ field: "centreFixed", value: true }]);
  assert.equal(result.runtime?.id, "typed-svg");
  assert.equal(result.runtime.stage, "documented");
  assert.ok(result.direction.every((item) => item.role === "contemporary-interpretation"));
  assert.equal(result.outcome, "abstain");
  assert.equal(result.refusal, "reviewed_method_unavailable");
  assert.deepEqual(result.methods, []);
  assert.throws(
    () => planTechnique({ ...approved, approvedDigest: "stale" }, request, host, library),
    /stale_approval/,
  );
});

test("the Python fact gate remains separate from an approved creative brief", () => {
  const approved = approveBrief(parseBrief("Keep the centre fixed.", "en"), 1);
  const contextual = planTechnique(
    approved,
    request,
    host,
    library,
    {},
    { text: "Arte óptico", locale: "es" },
  );
  assert.equal(contextual.outcome, "abstain");
  assert.equal(contextual.refusal, "historical_evidence_unavailable");
  assert.deepEqual(contextual.observations, []);
  assert.deepEqual(contextual.locks, [{ field: "centreFixed", value: true }]);
});

test("a documented runtime cannot adopt an incompatible approved medium", () => {
  const approved = approveBrief(parseBrief("3d scene.", "en"), 1);
  const result = planTechnique(approved, request, host, library);
  assert.equal(result.runtime, null);
  assert.equal(result.refusal, "runtime_or_medium_unavailable");
});

test("the historical bridge applies the caller's current source withdrawals", () => {
  const query = { text: "Poplars on the Epte", locale: "en" };
  assert.deepEqual(historicalEvidence({ ...query, withdrawnSources: ["tate-monet-2"] }), []);
  assert.throws(
    () => historicalEvidence({ ...query, withdrawnSources: ["unknown-source"] }),
    /history_unavailable/,
  );
  assert.throws(
    () => historicalEvidence({ ...query, withdrawnSources: ["--mode=research"] }),
    /invalid_history_query/,
  );
});

test("offline citation, revocation, numerical geometry, ranking and generation examples pass", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "gart-history-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const probe = spawnSync("python3", ["-B", "labs/viewpoint-studies/test_studies.py"], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, TMPDIR: directory },
  });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});
