import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";

/** What one invented case came to. Requests that change something are counted among all. */
export interface Tally {
  readonly status: string;
  readonly requests: number;
  readonly changes: number;
}

/**
 * Runs every case and compares it with the pinned file, so that an extra request is noticed. To
 * accept a change on purpose, copy the printed object into the file and say why.
 */
export async function matchBaseline(
  t: TestContext,
  file: URL,
  cases: Readonly<Record<string, () => Promise<Tally>>>,
): Promise<void> {
  const actual: Record<string, Tally> = {};
  const elapsed: number[] = [];
  for (const [name, run] of Object.entries(cases)) {
    const start = performance.now();
    actual[name] = await run();
    elapsed.push(performance.now() - start);
  }
  elapsed.sort((a, b) => a - b);
  const at = (share: number) => (elapsed[Math.ceil(elapsed.length * share) - 1] ?? 0).toFixed(1);
  const requests = Object.values(actual).reduce((sum, one) => sum + one.requests, 0);
  // Printed and not asserted, because it depends on the machine. It includes making the fixture.
  t.diagnostic(
    `${elapsed.length} cases, ${requests} requests, median ${at(0.5)} ms, p95 ${at(0.95)} ms`,
  );
  const text = JSON.stringify(actual, null, 2);
  assert.deepEqual(actual, JSON.parse(readFileSync(file, "utf8")), text);
}
