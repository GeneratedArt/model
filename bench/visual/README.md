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

### Composition and colour evidence

Run `node bench/visual/src/composition-benchmark.ts` with the approved sandboxed Chromium
fixture profile. The report binds six fresh-page replay cells, SVG proofs at 96, 240 and 600 DPI,
material stage readback and Display P3 Canvas conversion to the observed browser.
The matrix uses actual SVG decoding and Canvas readback. Add `--screen` for a separate
document screenshot comparison. A compositor timeout marks the screen lane partial and
retains the rest of the observations. Use `GART_RUN_COMPOSITION_MATRIX=1 pnpm test bench/visual`
to assert the readback matrix.
The report records elapsed wall time and Node peak RSS. Driver memory and physical displays
need independent measurements. Human preference stays pending.

PNG comparison validates embedded profile identity separately from pixel identity.
Known sRGB and Display P3 signalling is used for perceptual comparison. A tagged profile
that contradicts the supplied surface is refused. Unresolved transfer or ICC transforms
leave the appearance result unavailable. Transparent images can declare a black or white
comparison matte. Hidden RGB still contributes to exact byte and pixel diagnostics even when
it makes no difference on the selected matte. Existing structural similarity describes an
alpha-weighted global luma comparison, and independent human review remains separate.

### Linear GPU readback

The field harness uses `compareLinearReadback` for explicitly linear, top-left RGBA8 surfaces. It checks
buffer bounds before comparing, reports both digests, counts pixels and channels outside the frozen
tolerance and localizes the first differing channel. This technical result can diagnose a one-pixel
difference alongside the existing colour-managed PNG comparison and separate human review.
