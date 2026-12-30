# Artist System recipe fixture registry

Issue #179. The local proposal records a versioned Artist System release, model and model-card digests, holder and separate software and artwork licenses, rights digest and engine scope. A newer release cannot rewrite the pinned digest on an earlier proposal. Withdrawals refuse access even to an earlier release.

The fixture accepts a fixed set of bounded parameters for Canvas, p5.js, SVG and Three.js. An injected proposer may select a structure. Supplying its own seed, assets, budget or executable source causes refusal. Both the model-release and rights checks happen before the call. A recipe carries neither execution permission nor an artist approval.

```bash
python3 -B -m unittest discover -s native/python/creative
```

The tests cover 32 fixed engine and seed cases and negative scope, obsolete engine, lineage and revoked rights cases. Re-select a still-valid pinned release to roll back. Native dispatch, platform lineage integration and actual model comparison remain subject to the reviewed runtime and host contracts.
