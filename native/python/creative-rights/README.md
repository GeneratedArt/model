# Offline artist model and derivative policy

Issue [#184](https://github.com/GeneratedArt/model/issues/184). `assess` binds a synthetic
candidate to artwork, assets, model release, training-source provenance status, artist approval,
territory and current #7 decisions. `derivativeEvidence` in the conformance adapter projects a
decision from the existing rights engine. The caller verifies the exact decision digest.
Withdrawals and expired decisions withhold new use. Existing receipts remain historical records.

Print allocations require confirmed print terms and a current print rights receipt bound to the
order. A later terms change produces `terms_pending` for a mismatched order. Minor units use
integer basis points with a named remainder recipient. A partial refund reduces the distributable
amount before rounding. Unknown or disputed recipients leave the allocation pending. The separate
wei quote uses an exact synthetic result from the #31 contract oracle. Missing chain evidence
withholds a mint simulation. Legal approval, signed print terms and live states require external
evidence.

```sh
pnpm test governance/art-inputs
```

Rollback restores the earlier policy version and its exact historical receipts. Rerun rights
against the current decision set before considering new candidates.

A model-backed candidate needs a live `verify_model(model, territory, at)` result from the caller's
independent authority. The model record's approval digest and provenance label alone cannot
verify the license or artist approval.
