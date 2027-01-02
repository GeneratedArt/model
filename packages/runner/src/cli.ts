import { inspectRuntimeBundle } from "./bundles.ts";
import { Runner } from "./runner.ts";

if (process.argv[2] === "probe") {
  const { capability } = await Runner.create();
  console.log(JSON.stringify(capability, null, 2));
  process.exitCode = capability.status === "AVAILABLE" ? 0 : 3;
} else if (process.argv[2] === "inspect-bundle" && process.argv.length === 4) {
  try {
    console.log(JSON.stringify(inspectRuntimeBundle(process.argv[3] ?? "")));
  } catch {
    console.error("RUNTIME_BUNDLE_INVALID");
    process.exitCode = 3;
  }
} else {
  console.error("usage: node src/cli.ts probe | inspect-bundle DIRECTORY");
  process.exitCode = 2;
}
