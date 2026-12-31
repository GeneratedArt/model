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
