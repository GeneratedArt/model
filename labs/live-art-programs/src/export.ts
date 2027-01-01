import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installedHosts, profilePlan } from "./qualification.ts";
import { defaultScore } from "./score.ts";

const output = process.argv[2];
if (!output || process.argv.length !== 3) throw new Error("expected_fresh_profile_directory");
mkdirSync(output);

const extensions = {
  hydra: "js",
  supercollider: "scd",
  faust: "dsp",
  "web-audio": "json",
} as const;
const hosts = installedHosts();
const plans = (Object.keys(extensions) as (keyof typeof extensions)[]).map((profile) => {
  const { source, ...plan } = profilePlan(profile, defaultScore(), hosts);
  const filename = `${profile}.${extensions[profile]}`;
  writeFileSync(join(output, filename), source);
  return { ...plan, filename };
});
writeFileSync(
  join(output, "profile-plans.json"),
  JSON.stringify({ version: 1, scope: "process-local-host-probe", hosts, plans }, null, 2) + "\n",
);
