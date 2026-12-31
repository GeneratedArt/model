import { performance } from "node:perf_hooks";
import { mulberry32 } from "../../../bench/p5/src/streams.ts";

const samples = 40;

function measure(size) {
  const start = performance.now();
  const next = mulberry32(0xffffffff);
  const words = new Uint32Array(size);
  for (let i = 0; i < words.length; i++) words[i] = next() * 2 ** 32;
  return { elapsed: performance.now() - start, tail: words.at(-1) };
}

for (const words of [128, 4096, 65_536]) {
  const { elapsed: firstMs, tail } = measure(words);
  for (let i = 0; i < 8; i++) measure(words);
  const warm = Array.from({ length: samples }, () => measure(words).elapsed).sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      words,
      tail,
      samples,
      firstMs,
      p50Ms: warm.slice(19, 21).reduce((sum, duration) => sum + duration, 0) / 2,
      p95Ms: warm[37],
    }),
  );
}
console.log(
  JSON.stringify({
    processPeakRssKib: process.platform === "linux" ? process.resourceUsage().maxRSS : null,
  }),
);
