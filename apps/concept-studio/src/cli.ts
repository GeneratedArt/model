import { draft, FOLD_BRIEF, render, sensorStudy, start, verify } from "./index.ts";

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--sensor") {
  console.log(JSON.stringify(sensorStudy(), null, 2));
} else if (args.length === 0 || (args.length === 1 && args[0] === "--video")) {
  const result = render(start(draft(FOLD_BRIEF), "folded-forms", 14));
  if (result.status !== "rendered" || !verify(result)) {
    console.error("Studio fixture did not verify");
    process.exitCode = 1;
  } else if (args[0] === "--video") {
    process.stdout.write(result.video);
  } else {
    console.log(JSON.stringify(result.receipt, null, 2));
  }
} else {
  console.error("usage: node apps/concept-studio/src/cli.ts [--sensor | --video]");
  process.exitCode = 2;
}
