import { runDemo } from "./pipeline.ts";

const args = process.argv.slice(2);
const [flagFixture, fixture, flagSeed, seedText, flagPreset, preset = "lagoon"] = args;
if (
  (args.length !== 4 && args.length !== 6) ||
  flagFixture !== "--fixture" ||
  fixture === undefined ||
  flagSeed !== "--seed" ||
  seedText === undefined ||
  !/^\d{1,10}$/u.test(seedText) ||
  (args.length === 6 && flagPreset !== "--preset") ||
  (preset !== "lagoon" && preset !== "dusk")
) {
  console.error("usage: --fixture gradient-grid --seed <uint32> [--preset lagoon|dusk]");
  process.exitCode = 2;
} else {
  try {
    console.log(JSON.stringify(runDemo({ fixture, seed: Number(seedText), preset }), null, 2));
  } catch (error) {
    console.error(
      error instanceof Error &&
        ["invalid_fixture_request", "fixture_rights_denied"].includes(error.message)
        ? error.message
        : "fixture_failed",
    );
    process.exitCode = 1;
  }
}
