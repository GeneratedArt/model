import assert from "node:assert/strict";
import type { StoredPlan } from "@generatedart/cloudflare/change/planner";
import type { Tally } from "../../core/fixtures/baseline.ts";
import type { setup } from "./cloud.ts";

type World = Pick<ReturnType<typeof setup>, "cloud" | "run" | "recover">;

/** Carries a plan out and, if asked, undoes it. Planning counts too. */
export async function tally(w: World, stored: StoredPlan, isUndone = false): Promise<Tally> {
  let { status }: { status: string } = await w.run(stored);
  if (isUndone) status += `, ${(await w.run(await w.recover(stored.ref))).status}`;
  // A fault that hit nothing would leave a case that looks like any other.
  assert.deepEqual(w.cloud.faults, []);
  return { status, requests: w.cloud.requests.length, changes: w.cloud.changes.length };
}
