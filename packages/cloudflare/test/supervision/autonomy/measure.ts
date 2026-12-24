import { ShadowController, shadowReport } from "../../../src/supervision/autonomy/index.ts";
import { OWNER, person, SyntheticWorld } from "../../../src/supervision/autonomy/synthetic.ts";
import { syntheticAllowlist } from "../../../src/supervision/autonomy/synthetic.ts";
import { VirtualClock } from "../../../src/core/fixtures/index.ts";

// Time of single looks over 30 virtual days, with one incident a day. In memory.
const MINUTE = 60_000;
const LOOKS = 30 * 96 + 1;
const clock = new VirtualClock();
const world = new SyntheticWorld(clock);
const controller = new ShadowController(world.ports(), syntheticAllowlist());
const owner = person(OWNER);
await controller.restore(owner, controller.status(owner).stopRef ?? "");
const times: number[] = [];
for (let look = 0; look < LOOKS; look++) {
  world.value = look % 96 === 0 ? 500 : 1;
  const began = performance.now();
  const { stopped } = await controller.look();
  times.push(performance.now() - began);
  if (stopped !== null) throw new Error(stopped);
  clock.advance(15 * MINUTE);
}
times.sort((a, b) => a - b);
const at = (q: number) => Number((times[Math.floor(q * (LOOKS - 1))] ?? NaN).toFixed(3));
const { evidenceClass, unbrokenDays, looks, proposals } = shadowReport(
  world.events,
  [],
  "synthetic",
  15 * MINUTE,
);
console.log(
  JSON.stringify({
    ...{ evidenceClass, unbrokenDays, looks, proposals, actions: world.ran.length },
    ...{ providerRequests: 0, p50Ms: at(0.5), p95Ms: at(0.95) },
  }),
);
