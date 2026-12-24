// node evaluation/qualification/src/cli.ts verify <ledger.jsonl> [known-head]
// node evaluation/qualification/src/cli.ts example     synthetic: a pass, a masked domain, a stop
import { existsSync } from "node:fs";
import { sha256 } from "@generatedart/contracts";
import { POLICIES, syntheticCohort, syntheticResults } from "@generatedart/evaluation-protocol";
import { Ledger, readLedger } from "./ledger.ts";

const [command, path, head] = process.argv.slice(2);
if (command === "verify" && path) {
  if (!existsSync(path)) {
    console.error("the ledger file does not exist");
    process.exitCode = 1;
  } else {
    const { entries, head: last, afterKnownHead } = readLedger(path, head);
    console.log(JSON.stringify({ entries: entries.length, head: last, afterKnownHead }));
  }
} else if (command === "example") {
  const cohort = syntheticCohort("L3");
  const context = {
    specialist: "candidate-1",
    configDigest: sha256("config"),
    variant: "retrieval_only" as const,
    model: null,
    runtime: null,
    hardware: null,
    harnessRevision: "a".repeat(40),
    evidenceGeneration: sha256("generation"),
  };
  const ledger = new Ledger().recordRun(
    {
      cohort,
      policy: POLICIES.L3,
      results: syntheticResults(cohort, 76),
      seen: [],
      leakReport: {
        cohortDigest: cohort.digest,
        configDigest: context.configDigest,
        sources: ["synthetic prompt"],
        leaks: [],
        valuesNotSearchable: [],
      },
    },
    context,
    new Date("2026-03-01T00:00:00.000Z"),
  );
  const [entry] = ledger.entries;
  if (entry?.body.kind === "run") {
    const { disposition, qualifies, accepted, total, reasons, domains, evidenceClass } = entry.body;
    console.log(
      JSON.stringify(
        {
          evidenceClass,
          disposition,
          qualifies,
          accepted,
          total,
          reasons,
          domains,
          scope: ledger.scope("candidate-1", context.configDigest, new Date()),
        },
        null,
        2,
      ),
    );
  }
} else {
  console.error("usage: cli.ts verify <ledger.jsonl> [known-head] | example");
  process.exitCode = 2;
}
