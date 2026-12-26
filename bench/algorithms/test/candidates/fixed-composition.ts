import { mulberry32, poissonDisk } from "../../src/library/index.ts";

/** A deliberate fixed composition: always the same arrangement, whatever the seed. */
export default {
  "poisson-disk": (w: number, h: number, r: number) => poissonDisk(w, h, r, mulberry32(7)),
};
