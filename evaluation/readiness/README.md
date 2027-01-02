# Exact-revision readiness

Issue #177. `reconcile` consumes provider-resolved PR metadata and verified
criterion and review receipts. It returns an issue suggestion with the precise
missing acceptance evidence. The review binds the exact tree and the ordered
criterion result digest. A merge can establish implementation. A passing
qualification requires observed evidence, reviewed criteria and authorized scope.

The history fixture records GitHub's merged state for #172 and #173 while
leaving independent qualification missing. A failed component benchmark
can therefore coexist with successful portable CI. Reconstruct the baseline
from `da1d89ee`, the audited main `b5c1cc08` and current main `84bdcb24`.
[PR #172](https://github.com/GeneratedArt/model/pull/172) ·
[PR #173](https://github.com/GeneratedArt/model/pull/173)

Keep the ledger's expected head digest outside the mutable ledger.
`verifyLedger` catches removal, duplication or replacement. Run
`pnpm test evaluation/readiness`. Roll back by selecting the previous anchored
snapshot. This interface generates suggestions for human review.

A pull closed without a merge is blocked even if retained receipts show that its tests passed.
Technical test evidence and independent exact-revision review remain separately recorded.
