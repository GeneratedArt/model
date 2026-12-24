/** Prints how long reads of the synthetic project take: `node <this file> [runs]`. */
import { performance } from "node:perf_hooks";
import { context } from "../graph/support.ts";
import { world } from "./world.ts";

const runs = Number(process.argv[2] ?? 200);
const refresh: number[] = [];
const compare: number[] = [];
let requests = 0;
for (let i = 0; i < runs; i++) {
  const { host, inventory, tools } = world();
  const start = performance.now();
  await inventory.refresh(host, context());
  const middle = performance.now();
  await tools.compareInventory.run(host, context(), { baselineRef: "source" });
  refresh.push(middle - start);
  compare.push(performance.now() - middle);
  requests = host.client.sent.length;
}
const p95 = (all: number[]) =>
  Number((all.toSorted((a, b) => a - b)[Math.ceil(all.length * 0.95) - 1] ?? NaN).toFixed(1));
console.log(
  JSON.stringify({
    ...{ evidenceClass: "synthetic", node: process.version, runs, requestsPerRefresh: requests },
    p95Ms: { refresh: p95(refresh), compare: p95(compare) },
  }),
);
