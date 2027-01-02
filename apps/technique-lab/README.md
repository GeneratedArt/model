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

## Local raster references and failed renders

Supply a `RasterEvidence` with an exact `RasterReference` and an already approved local
RGBA8 reader. The caller supplies straight-alpha decoded bytes at 8–128 pixels per side.
The existing rights graph must bind `rasterReferenceDigest(reference)` to an asset with an
active `image-study` grant. The lab checks that grant before calling the reader, checks the
returned byte length and digest and rechecks the graph before emitting an observation.
A diagram or raster can supply cues for one request.

Four widely separated opaque islands can suggest minimum-spacing methods. Mixed opacity
can suggest a source-over comparison with bounded layer opacity. A fully transparent
sample produces an abstention and an explicit pixel observation. A candidate still needs
the same reviewed method, runtime compatibility, and exact citation and indexing grants
as a written brief. Pixel observations describe the supplied reference. The cause of a
failure and any reconstruction of stylistic intent require separate evidence.

The existing authored benchmark measures matching techniques. The focused raster test
also scores four predefined creative decisions under matched requests with and without
pixel evidence. It checks correct method selection, appropriate abstention and changed
rights. This measures a deterministic input ablation on original synthetic data. A
foundation-model comparison requires an approved local model bundle and independent
scoring. Run paired arms on the same brief, reference, seed, runtime and budgets, with an
identical model revision and with retrieval either disabled or supplying only approved
records. Judge method suitability, editable controls, evidence, and refusal separately
from execution and visual quality. Keep analyst labels outside the retrieval context.
The foundation-model arm is currently unmeasured.

Roll back by omitting the optional raster reference and using the existing brief or diagram
entry point with current rights.
