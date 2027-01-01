# Technique retrieval bench

Issue [#208](https://github.com/GeneratedArt/model/issues/208). The TypeScript integration validates
an approved concept, retains artist locks, consults existing art-direction and language selection
interfaces and excludes unreviewed or incompatible technical cards. Method citations and
contemporary concept directions occupy different fields. When the runtime or reviewed method is
unavailable, the integration abstains.

A contextual query goes through the local Python fact gate. The bridge keeps approved source
citations and interpretation separate, and leaves the original brief locks attached on abstention.
Pass the current withdrawn source IDs through `HistoryQuery.withdrawnSources` for contextual lookup.
An unrecognized ID causes the historical lookup to fail closed.

The separate Python test lane ranks original synthetic queries with lexical, controlled-facet and
hybrid matching. It applies target, input, work budget, admitted ID and withdrawal checks before
ranking. Each fixture describes a cue, assumptions, a counterexample and fallback. The benchmark
contains 40 authored prompts, 10 unsupported examples and specific incompatibility cases. No
trained ranker or independently evaluated corpus takes part in this fixture.

Run `python3 -B labs/viewpoint-studies/studio.py --evaluate` and
`pnpm test knowledge/creative apps/technique-lab`. To roll back, restore the previous allowed
method snapshot and its effective withdrawals.

## Rights-gated method selection

Pass a bounded `TechniqueRequest` and an exact-digest rights graph from the trusted local policy
service to `retrieveTechniques`. A card needs a current independent library approval, checked
technical citations and live permissions for indexing and citation. Display is evaluated
separately. An optional normalized primitive diagram needs its own digest-bound image-study
grant before feature extraction. The extractor reads no paths, images, scripts or embedded
references. It estimates coarse relationships from original or separately cleared geometry.

Request fields declare the target, available inputs, precision ceiling and a bounded relative
work budget. Controlled relationships use language-specific cues and optional explicit facets.
The output contains at most three candidates, technical citations, editable numeric bounds, a
recipe intent and a separate repair hint. The recipe is an input for downstream review and
translation. It advertises no cleared source asset or automatic execution.

`planTechnique` accepts this selection request as an optional final argument. An approved brief
continues to preserve the artist's locks, and missing rights or an incompatible runtime cause
abstention. Optional historical queries accept place, material, relation and a date interval.
Their bridge reads facts only and preserves source path, revision and digest.

Run `pnpm test apps/technique-lab knowledge/creative knowledge/art-history`. The expanded synthetic
benchmark compares text-only lexical matching, supplied semantic relationships and hybrid matching.
The authored labels are development evidence. No independent ranking labels or live model were
used. Structured input quality and text-only recall are reported separately. Restore the earlier
catalogue and policy snapshot for replay, keeping the latest withdrawals in effect.
