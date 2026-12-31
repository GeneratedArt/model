import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { derivativeEvidence } from "../src/derivative.ts";
import { AT, grant, graph } from "./support.ts";
import { royaltyAmount } from "../../../bench/contracts/src/oracle.ts";

test("the offline rights receipt passes withdrawal and exact terms checks and compares wei to #31", () => {
  const vectors = [
    [101, 333],
    [3, 5000],
    [1_000_000, 245],
    [999, 0],
  ] as const;
  const evidence = vectors.map(([wei, rate]) => {
    const expected = royaltyAmount(BigInt(wei), BigInt(rate));
    assert.equal(typeof expected, "bigint");
    return [wei, rate, Number(expected)];
  });
  const revision = sha256("fixture derivative subject");
  const subject = "projected-original-art";
  const g = graph(
    [{ id: subject, kind: "artist-source", material: "synthetic", digest: revision }],
    [grant(subject, ["transform"])],
  );
  const projected = derivativeEvidence(
    g,
    { subject, purpose: "transform", at: AT, context: { territory: "GB" } },
    revision,
  );
  assert.equal(projected.outcome, "eligible");
  assert.throws(
    () => derivativeEvidence(g, { subject, purpose: "transform", at: AT }, revision),
    /revision_unverified/,
  );
  const result = spawnSync("python3", ["-B", "native/python/creative-rights/test_policy.py"], {
    cwd: new URL("../../..", import.meta.url),
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      GENERATEDART_TEST_CONTRACT_VECTORS: JSON.stringify(evidence),
      GENERATEDART_TEST_RIGHTS_PROJECTION: JSON.stringify(projected),
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
