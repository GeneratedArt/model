import assert from "node:assert/strict";
import { test } from "node:test";
import { TASKS, summarizeArtistWorkflow, type Decision } from "../src/index.ts";

test("twenty blind-comparison fixtures retain veto, disagreement and missing panel evidence", () => {
  assert.equal(TASKS.length, 20);
  const input: Decision = {
    task: "colour-profile.1",
    workflow: "manual",
    disposition: "vetoed",
    elapsedMs: 50,
    costMicros: null,
    operator: "one",
    reproducer: null,
  };
  const report = summarizeArtistWorkflow(
    [
      input,
      {
        ...input,
        workflow: "code-and-image",
        disposition: "accepted",
        costMicros: 12,
        reproducer: "two",
      },
    ],
    100,
  );
  assert.equal(report.panelStatus, "pending");
  assert.equal(report.scores[0]?.vetoes, 1);
  assert.equal(report.disagreements, 1);
  assert.equal(report.scores[2]?.costPerAccepted, 12);
  assert.throws(() =>
    summarizeArtistWorkflow([{ ...input, disposition: "accepted", reproducer: "one" }], 100),
  );
});
