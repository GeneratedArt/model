export default {
  "seeded-prng": () => {
    throw new TypeError("deliberate failure");
  },
  "l-system": (axiom: string) => {
    const hoard: string[][] = [];
    for (;;) hoard.push(new Array<string>(1_000_000).fill(axiom));
  },
};
