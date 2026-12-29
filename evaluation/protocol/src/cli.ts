import { decodeUtf8, isPlainObject } from "@generatedart/contracts";
import { score } from "./index.ts";

// Read a bounded JSON envelope from the evaluator. Print only aggregate scores.
try {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk) || (bytes += chunk.length) > 256 * 1024) throw new Error();
    chunks.push(chunk);
  }
  const input: unknown = JSON.parse(decodeUtf8(Buffer.concat(chunks)));
  if (!isPlainObject(input) || Object.keys(input).length !== 2) throw new Error();
  const report = score(input["manifest"], input["submission"]);
  console.log(JSON.stringify(report));
  process.exitCode = report.thresholdsMet ? 0 : 1;
} catch {
  console.error("Invalid or blocked evaluation");
  process.exitCode = 2;
}
