# Public specialist tasks

Issue #195. There are 48 public development cases across recipe edits, shader
localization, scene prediction and visual change. Two factual/repository cases
exercise a pinned source span and an evidence-aware refusal. Each check is
fixed in the evaluator before submitting responses. The tests use oracle
controls and intentionally invalid attempts. They give no credit to a model.

The result includes missing, invalid, refused, skipped and unsupported evidence
alongside separate first-attempt and bounded-repair outcomes. Compute cost per
accepted result over all attempts, including those that fail. An unmeasured
price stays null. p50 and p95 use nearest rank. Uncertainty uses Wilson
intervals on complete lineage clusters under an independent-cluster
assumption. The observed gate is in `evaluation/protocol`.

Run `pnpm test evaluation/specialist-tasks`. Rotate any compromised private
cohort through the evaluator. Public examples stay development-only.
