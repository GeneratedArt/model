# Artist System recipe fixture registry

Issue #179. The local proposal records a versioned Artist System release, model and model-card digests, holder and separate software and artwork licenses, rights digest and engine scope. A newer release cannot rewrite the pinned digest on an earlier proposal. Withdrawals refuse access even to an earlier release.

The fixture accepts a fixed set of bounded parameters for Canvas, p5.js, SVG and Three.js. An injected proposer may select a structure. Supplying its own seed, assets, budget or executable source causes refusal. Both the model-release and rights checks happen before the call. A recipe carries neither execution permission nor an artist approval.

```bash
python3 -B -m unittest discover -s native/python/creative
python3 -B native/python/creative/experiment.py
python3 -B native/python/creative/experiment.py --canvas-fixture
```

The tests cover 32 fixed engine and seed cases and negative scope, obsolete engine, lineage and revoked rights cases. Re-select a still-valid pinned release to roll back. Native dispatch, platform lineage integration and actual model comparison remain subject to the reviewed runtime and host contracts.

The v1 registry snapshot contains ordered immutable releases and withdrawals. Restoring it requires the digest supplied by the current trusted host. A withdrawn release stays withdrawn after restart. Loading an earlier snapshot is not a revocation override. The Python recipe has a separate digest and carries a release reference, purpose, output constraints, seed and budget. The TypeScript host must authorize the exact release and rights again before composing a graph. It can bind an independently verified draft manifest to that recipe.

The comparison command replays the same 32 briefs through a deterministic baseline and two injected fixture adapters representing schema-guided and unconstrained output. Initial refusals stay in the denominator after a single separately admitted repair. The fixtures cover the four configured engines. GLSL and other renderer definitions require separate reviewed registration. Model quality, renderer execution, commercial lineage and artist review are outside this fixture evidence.
