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
