import { hardware } from "./hardware.ts";
import { fixtureStudio } from "./runtime.ts";
import { FIXTURES } from "./studio.ts";

const args = process.argv.slice(2);
const explicit =
  (args[2] === "--profile" && args[3] === "fixture") ||
  (args[0] === "run" && args[1] === "--profile" && args[2] === "fixture");
const studio = fixtureStudio(process.env, explicit);

if (
  (args.length === 2 || (args.length === 4 && explicit)) &&
  args[0] === "doctor" &&
  args[1] === "--json"
) {
  const report = studio.doctor(explicit ? "fixture" : "");
  console.log(
    JSON.stringify({
      host: hardware(),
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
    const stop = () => {
      studio.stop();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
      const report = await studio.run(alias, fixture);
      console.log(JSON.stringify(report));
      if (report.status === "blocked") process.exitCode = 1;
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
} else if (args.length === 1 && args[0] === "stop") {
  console.log(JSON.stringify({ status: studio.stop() }));
} else {
  console.error(
    "usage: doctor --json [--profile fixture] | run --profile <alias> --task <fixture> | stop",
  );
  process.exitCode = 2;
}
