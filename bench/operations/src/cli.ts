import { loadMatrix, renderMatrix } from "./matrix.ts";
import { report } from "./report.ts";

const [command, source] = process.argv.slice(2);
if (command === "matrix") console.log(renderMatrix(loadMatrix()));
else if (command === "report" && source !== undefined) {
  const result = report(loadMatrix(), source);
  console.log(JSON.stringify(result, null, 2));
  if (result.problems.length > 0) process.exitCode = 1;
} else {
  console.error("usage: cli.ts matrix | cli.ts report <product checkout>");
  process.exitCode = 2;
}
