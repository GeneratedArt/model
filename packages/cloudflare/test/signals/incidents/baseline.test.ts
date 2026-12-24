import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { structuredDigest } from "@generatedart/contracts";
import { createIncidentReport } from "@generatedart/cloudflare/signals/incidents";
import { context } from "../contracts/provider.ts";
import { SCENARIOS, stage, WINDOW, type Scenario } from "./scenarios.ts";

interface Entry {
  readonly requests: number;
  readonly incidents: number;
  /** Over every report of the scenario. */
  readonly digest: string;
}

// To accept a change on purpose, copy the printed object into baseline.json and say why.
void test("requests and reports of every scenario match the pinned baseline", async (t) => {
  const url = new URL("baseline.json", import.meta.url);
  const pinned = JSON.parse(readFileSync(url, "utf8")) as Record<string, Entry>;
  const actual: Record<string, Entry> = {};
  const elapsed: number[] = [];
  for (const [name, scenario] of Object.entries(SCENARIOS) as [string, Scenario][]) {
    const p = stage(scenario);
    const start = performance.now();
    const outcome = await createIncidentReport(p, context(), {
      scopeAlias: "main",
      window: WINDOW,
    });
    elapsed.push(performance.now() - start);
    assert.ok(outcome.data);
    assert.equal(outcome.provenance.requests, p.client.calls.length);
    actual[name] = {
      requests: outcome.provenance.requests,
      incidents: outcome.data.packets.length,
      digest: structuredDigest(
        "cloudflare/incident-baseline/v1",
        outcome.data.packets.map(({ report }) => report.digest),
      ),
    };
  }
  elapsed.sort((a, b) => a - b);
  const at = (share: number) => (elapsed[Math.ceil(elapsed.length * share) - 1] ?? 0).toFixed(0);
  // Printed and not asserted, because it depends on the machine.
  t.diagnostic(`${elapsed.length} runs, median ${at(0.5)} ms, p95 ${at(0.95)} ms`);
  assert.deepEqual(actual, pinned, JSON.stringify(actual, null, 2));
});
