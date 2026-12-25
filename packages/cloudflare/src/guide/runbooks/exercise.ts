// Practise with made-up incidents. Nothing leaves this process.
//   node packages/cloudflare/src/guide/runbooks/exercise.ts            all, with the solution
//   node packages/cloudflare/src/guide/runbooks/exercise.ts <id>       the question only
//   node packages/cloudflare/src/guide/runbooks/exercise.ts <id> <a|b|c>
import { MANIFEST } from "../../core/operations/index.ts";
import { INCIDENTS, type Incident } from "./incidents.ts";

const say = (text: string): void => {
  process.stdout.write(`${text}\n`);
};
const evidenceOf = (evidence: object): string =>
  Object.entries(evidence)
    .map(([name, value]) => `  ${name}: ${String(value)}`)
    .join("\n");

async function play(incident: Incident, showsChecks: boolean): Promise<boolean> {
  const { evidence, checks, requests, changes, operations } = await incident.play();
  say(`\n${incident.id}: ${incident.title}\n${evidenceOf(evidence)}`);
  const isSound = checks.every(({ holds }) => holds);
  if (showsChecks) {
    for (const { what, holds } of checks) say(`  [${holds ? "x" : " "}] ${what}`);
    say(`  ${String(requests)} requests, ${String(changes)} changes, evidenceClass: synthetic`);
    for (const id of operations) {
      const { permissionCandidates } = MANIFEST.get(id).descriptor;
      say(`  ${id}: any of ${permissionCandidates.join(", ")}`);
    }
  }
  return isSound;
}

const [id, answer] = process.argv.slice(2);
if (id === undefined) {
  let failed = 0;
  for (const incident of INCIDENTS) {
    if (!(await play(incident, true))) failed++;
    say(`  -> ${incident.choices[incident.right]}. See ${incident.runbook}`);
  }
  say(`\n${String(INCIDENTS.length - failed)} of ${String(INCIDENTS.length)} behave as described`);
  say(`Operations manifest ${MANIFEST.digest}`);
  process.exitCode = failed === 0 ? 0 : 1;
} else {
  const incident = INCIDENTS.find((one) => one.id === id);
  if (incident === undefined) {
    say(`Unknown. There are: ${INCIDENTS.map((one) => one.id).join(", ")}`);
    process.exitCode = 2;
  } else if (answer === undefined) {
    await play(incident, false);
    say(`\n${incident.question}`);
    for (const [letter, text] of Object.entries(incident.choices)) say(`  ${letter}) ${text}`);
  } else {
    const isRight = answer === incident.right;
    say(`${isRight ? "Right" : "Not that"}. ${incident.why}\nRead ${incident.runbook}`);
    process.exitCode = isRight ? 0 : 1;
  }
}
