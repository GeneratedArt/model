import { arch, availableParallelism, platform } from "node:os";
import { FIXTURES, LocalStudio } from "./studio.ts";

const args = process.argv.slice(2);
const studio = new LocalStudio([], {
  now: () => Date.now(),
  inspect: () => {
    throw new Error("no configured profiles");
  },
  run: async () => {
    throw new Error("no configured launcher");
  },
});

if (args.length === 2 && args[0] === "doctor" && args[1] === "--json") {
  const report = studio.doctor("");
  console.log(
    JSON.stringify({
      host: { platform: platform(), arch: arch(), logicalCpus: availableParallelism() },
      ...report,
    }),
  );
} else if (
  args.length === 5 &&
  args[0] === "run" &&
  args[1] === "--profile" &&
  args[3] === "--task"
) {
  const fixture = FIXTURES.find((name) => name === args[4]);
  const alias = args[2];
  if (fixture === undefined || alias === undefined || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(alias)) {
    console.error("invalid_argument");
    process.exitCode = 2;
  } else {
    const report = await studio.run(alias, fixture);
    console.log(JSON.stringify(report));
    if (report.status === "blocked") process.exitCode = 1;
  }
} else if (args.length === 1 && args[0] === "stop") {
  console.log(JSON.stringify({ status: studio.stop() }));
} else {
  console.error("usage: doctor --json | run --profile <alias> --task <fixture> | stop");
  process.exitCode = 2;
}
