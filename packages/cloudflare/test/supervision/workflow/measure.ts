import { Workflow } from "../../../src/supervision/workflow/index.ts";
import { VirtualClock, fixtureContext } from "../../../src/core/fixtures/index.ts";
import {
  syntheticDiagnosis,
  syntheticIncident,
  syntheticPlan,
  syntheticPorts,
} from "../../../src/supervision/workflow/synthetic.ts";

// Time of whole synthetic incidents, without storage or any provider.
const RUNS = 300;
const as = (role: string) =>
  fixtureContext({
    principalId: `agent:${role}`,
    ...{ environment: "preview", deadline: "2026-01-01T02:00:00.000Z" },
  });
const times: number[] = [];
let steps = 0;
for (let run = 0; run < RUNS; run++) {
  const clock = new VirtualClock();
  const { ports, approvals, executor } = syntheticPorts(clock);
  const flow = new Workflow(ports);
  const began = performance.now();
  const incident = syntheticIncident(clock.now());
  const { id } = await flow.open(as("observer"), incident);
  await flow.diagnose(
    as("observer"),
    id,
    syntheticDiagnosis(incident.evidence.map((e) => e.digest)),
  );
  await flow.plan(as("planner"), id, syntheticPlan());
  await flow.takeBranch(as("executor"), id);
  const { changeDigest } = await flow.submit(as("executor"), id);
  if (changeDigest === null) throw new Error("nothing was submitted");
  const checks = syntheticPlan().requiredChecks.map((name) => ({
    name,
    status: "passed" as const,
  }));
  await flow.review(as("reviewer"), id, { verdict: "approve", changeDigest, checks });
  const expiresAt = "2026-01-01T00:30:00.000Z";
  const binding = flow.approvalFor(as("planner"), id, expiresAt);
  const approvalRef = approvals.give("human:owner", binding);
  const { state } = await flow.execute(as("executor"), id, { approvalRef, expiresAt });
  if (state !== "resolved") throw new Error(state);
  times.push(performance.now() - began);
  steps += executor.ran.length;
}
times.sort((a, b) => a - b);
const at = (q: number) => Number((times[Math.floor(q * (RUNS - 1))] ?? NaN).toFixed(2));
console.log(
  JSON.stringify({
    ...{ evidenceClass: "synthetic", incidents: RUNS, simulatedSteps: steps },
    ...{ providerRequests: 0, p50Ms: at(0.5), p95Ms: at(0.95) },
  }),
);
