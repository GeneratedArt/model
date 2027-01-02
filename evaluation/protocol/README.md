# Evaluation cohorts and promotion gates

First scoring component for [#6](https://github.com/GeneratedArt/model/issues/6). It reports whether the numerical thresholds were met on a complete cohort. It has no authority to promote a model.

## Reproduce

From the repository root with the workspace installed, run:

```sh
node scripts/test.mjs evaluation/protocol
node evaluation/protocol/src/cli.ts < "$PRIVATE_EVALUATION_JSON"
```

The tests include a complete synthetic [fixture builder](test/score.test.ts). For L1 it reports 45 accepted and 5 abstained out of 50. Changing a single accepted result to abstained gives 44/50 and misses the threshold. A missing mandatory check blocks both examples. Test data grants no real qualification.

The CLI expects one UTF-8 JSON object with exactly two fields, `manifest` and `submission`, at most 256 KiB. Supply it from a trusted evaluator outside Git. Exit 0 means the thresholds were met, 1 means they were missed and 2 means invalid or blocked input. The output contains aggregate counts and digests only. Keep even this output private for private cohorts. Consumers must check evidenceClass and require a separate authorization decision. promotionAuthorized is always false.

## Freeze before evaluation

An independent evaluator must separate development and holdout data by project family, repair lineage and time. Split before retrieval or prompt tuning. Keep private labels, input text and expected answers away from writers, search indexes and public CI. Freeze the rubric, tolerances, exclusions, required checks and resource limits before running any cases. Retire a cohort once its answers inform a fix.

Use opaque SHA-256 identifiers in the form `sha256:` followed by 64 lowercase hex characters. Use opaque random identifiers for sensitive records, never hashes of short answers. The version 1 manifest contains:

- version (1), level (L1, L2 or L3), revision (40 lowercase hex characters) and evidenceClass (synthetic or observed).
- model, runtime and rubric digests, distinct writer and reviewer identifiers.
- cases, an ordered array of pairs {id, lineage}. Each identifier and each lineage must be unique within the cohort.

Freeze the value of `cohortDigest(manifest)` independently. The trusted caller must check the manifest against its frozen copy before calling `score(manifest, submission)`. The submission contains:

- cohort (that digest), revision and reviewer matching the manifest.
- controls with affirmative boolean checks for provenance, budget, disjoint, blind, permissions, noCriticalRegressions and toolchain. Any failed or unknown control blocks the report.
- results with one entry per case. Each has id, outcome (accepted, rejected or abstained), mandatoryChecks (true when all required checks ran and passed) and oracle (boolean for L3, null otherwise).

A negative domain judgment counts against the L3 oracle rate. An unrun oracle blocks scoring. A completed but incorrect answer counts as rejected. An abstention remains in the denominator. The evaluator should mark a correct refusal on a designated unanswerable question as accepted only when the frozen rubric explicitly calls for that refusal.

| Level | Cohort                | Numerical threshold                        |
| ----- | --------------------- | ------------------------------------------ |
| L1    | 50 cited answers      | 45 accepted                                |
| L2    | 50 supervised repairs | 40 accepted                                |
| L3    | 100 multi-file tasks  | 70 accepted and 90 domain-oracle successes |

Wilson intervals are descriptive under an independent-case assumption. They do not determine the verdict. Reordering the same results preserves counts but changes the submission digest.

## Trust and rollback

The package checks consistency of submitted JSON. It cannot authenticate reviewers, independently verify budget or isolation, find overlap with undisclosed cohorts, or establish that a declared runtime actually ran. Those checks belong to the evaluator and evidence consumers in #177 and #181. A caller controlling both inputs can fabricate consistent data. The CLI uses Node JSON parsing, so only accept unambiguous records from a trusted serializer with unique keys.

No persistent state or model access is required. To roll back, disconnect callers and revert this package change. Keep earlier reports with their original scoring version.

## Evidence-controlled scoring

`scoreVerified` accepts the same manifest and results plus a trusted host port.
The host supplies an independently stored freeze digest, the current exact
repository/base/head/tree and model/runtime/toolchain identity, expected
reviewer, current clock, revocation state, and seven separately issued control
receipt digests. The freeze binds the original cohort, rubric, writer and
reviewer. An evaluator-owned split record binds holdout cases and checks source,
artist, seed, project and derivative lineages against the development set.
The control receipts bind the result bytes and their own evidence artifact.
A claimant cannot submit its own store, expected digest, or affirmative checks.

`score` and the v1 CLI retain PR #197's numerical results for existing callers.
Use `scoreVerified` for evidence-linked adjudication. Keeping an external copy
of the original freeze is required to detect a substituted but internally
consistent manifest. The trust port must read from private evaluator-owned
storage. This repository provides no signing, independent approval or
promotion action. See the regression for 45/50 with fixture evidence and the
same result blocked after substitution or revocation.

Run `pnpm test evaluation/protocol`. Remove the verified consumer to roll back.

## Captured attempts

`scoreCapturedCohort` adds per-attempt provenance to the same thresholds. The evaluator freezes a
capture plan before running a holdout. The plan binds the existing cohort freeze, exact identity,
ordered case and stimulus digests, required checks, expected refusals and resource and attempt
limits. The writer receives only the stimulus and permitted diagnostics.

An evaluator-controlled capture binds each observed attempt to its case, ordinal, stimulus and
output digest. The capture producer verifies the output bytes, completion and teardown before
recording it. A separate observation records the judgment and measured signals. Candidate
responses provide neither record. Cost, human work and unavailable checks remain nullable.
Retried work stays within the case budget. A later fix cannot erase an unauthorized action or
critical regression.

Use `prepareCapturedCohort` only inside the private evaluator to assemble the submission and its
attempt-index artifact before issuing control receipts. The provenance receipt must name that
index. Changing an attempt requires fresh review even when the final answer is unchanged.
`scoreCapturedCohort` returns aggregate first-attempt, repair and resource measurements. Keep the
holdout, captures and index private. Only the original evaluator and its trusted store can
establish observed evidence, and formal authorization is a separate decision.
