#!/usr/bin/env node
/**
 * node src/cli.ts validate <graph.json>
 * node src/cli.ts decide <graph.json> <subject> <purpose> <instant> [context-json]
 *
 * Exit codes: 0 valid or eligible, 1 invalid or denied, 2 usage error, 3 pending review.
 */
import { readFileSync } from "node:fs";
import { decide, graphProblems } from "./index.ts";
import type { Purpose, RequestContext } from "./index.ts";

const [command, file, subject, purpose, at, context] = process.argv.slice(2);
if (command === "validate" && file) {
  const problems = graphProblems(JSON.parse(readFileSync(file, "utf8")));
  for (const p of problems) console.error(p);
  if (!problems.length) console.log("valid");
  process.exitCode = problems.length ? 1 : 0;
} else if (command === "decide" && file && subject && purpose && at) {
  const decision = decide(JSON.parse(readFileSync(file, "utf8")), {
    subject,
    purpose: purpose as Purpose,
    at,
    context: (context ? JSON.parse(context) : {}) as RequestContext,
  });
  console.log(JSON.stringify(decision));
  process.exitCode = { eligible: 0, denied: 1, pending_review: 3 }[decision.outcome];
} else {
  console.error(
    "usage: cli.ts validate <graph.json> | decide <graph.json> <subject> <purpose> <instant> [context-json]",
  );
  process.exitCode = 2;
}
