import { compositionMatrix } from "./composition-matrix.ts";

const [flag, ...extra] = process.argv.slice(2);
if (extra.length > 0 || (flag !== undefined && flag !== "--screen"))
  throw new Error("unknown_composition_benchmark_option");
const result = await compositionMatrix(flag === "--screen" ? "screen" : "raster");
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.status === "matched" ? 0 : result.status === "drift" ? 2 : 3;
