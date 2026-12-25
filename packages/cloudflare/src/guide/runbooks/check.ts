// Lists what is wrong with the runbooks today, their age included.
import { readdirSync, readFileSync } from "node:fs";
import { checkInstructions } from "./instructions.ts";

const folder = new URL("./", import.meta.url);
let count = 0;
for (const file of readdirSync(folder).filter((name) => name.endsWith(".md"))) {
  const problems = checkInstructions(readFileSync(new URL(file, folder), "utf8"), {
    now: Date.now(),
  });
  for (const problem of problems) process.stdout.write(`${file}: ${problem}\n`);
  count += problems.length;
}
process.stdout.write(`${String(count)} problems\n`);
process.exitCode = count === 0 ? 0 : 1;
