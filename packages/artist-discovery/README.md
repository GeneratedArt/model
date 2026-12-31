# Permission-scoped artist discovery

Issue [#50](https://github.com/GeneratedArt/model/issues/50). `discover` ranks consented
release metadata by keyword and tags after checking artist scope, versioned artwork, software,
optional model and journal grants. Retrieval requires indexing as well as the requested use. An optional descriptor requires transformation permission for that release. A preview has a separate display check. The latest release
determines availability, including when a release is withdrawn. The response includes release
version, issuer, attribution and matching terms for permitted results.

A matching original public release returns a cited result. A superseded or revoked release
disappears on the next query, as do revoked preview references. Use the same entry point when
refreshing saved results. Its receipt records the current graph and revocation epoch. An optional
ranking port needs independently confirmed local qualification and evaluation rights for the
exact model. The fixture environment exercised the deterministic ranker and its diversity option.

The measurement command compares 30 authored synthetic judgements at 100 and 1,000 records.
It reports recall@5, nDCG@5, artist coverage, latency and fixture digests. Independent blinded
judgements, approved embeddings and linked production registry evidence remain pending.

```sh
pnpm test packages/artist-discovery
node packages/artist-discovery/test/measure.ts
```

Rollback selects the earlier ranking implementation against the current rights graph and
checkpoint. Preserve release replacements and withdrawals.
