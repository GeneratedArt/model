# Visual regression

Issue [#27](https://github.com/GeneratedArt/model/issues/27). Run `pnpm test bench/visual`.
Bind a frozen surface profile, alpha declaration and frame to encoded and decoded fingerprints.
An equivalent re-encoded PNG passes an exact pixel policy. A one-pixel defect fails with its
bounds and channel delta. Incompatible dimensions, profile and clocks require their own diagnosis.

The comparison exposes byte and pixel identity, changed share, alpha-weighted global SSIM and Oklab delta
where an opaque sRGB interpretation is available. The acceptance policy is fingerprinted separately.
An independent review can record disagreement and veto. Missing review stays pending. Driver time and
memory observations live in the benchmark record. Restore the independently approved baseline and its
policy together to roll back.
