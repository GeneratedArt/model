import { Runner } from "./runner.ts";

if (process.argv[2] === "probe") {
  const { capability } = await Runner.create();
  console.log(JSON.stringify(capability, null, 2));
  process.exitCode = capability.status === "AVAILABLE" ? 0 : 3;
} else {
  console.error("usage: node src/cli.ts probe");
  process.exitCode = 2;
}
