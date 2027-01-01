# Field colour

Issue [#218](https://github.com/GeneratedArt/model/issues/218). Run `pnpm test packages/field-colour`.
A v1 palette specifies interpolation, hue travel, stop order, opacity and optional locked swatches.
The 359° to 1° short arc reaches 0°, grey inherits a defined hue, and a cyclic interference study
returns identical values after a full turn. Phase, magnitude and uncertainty have separate encodings.

Display output supports D65 sRGB and Display P3 with hue-preserving chroma reduction. The original
half-white comparison gives approximately 127/128 in the encoded compatibility path and 188 in
linear light. Missing and zero inputs have explicit diagnostics, and out-of-gamut pixels retain a flag.
The output includes contrast measurements, with print ICC qualification left to the proofing owner.
Palette edits preserve the supplied input and geometry identities. Restore the earlier palette and
swatch digest to roll back.

### Studies and layer controls

`studyPalette` creates analogous, opposed or cyclic OKLCH stops with optional swatch locks.
`fieldStudy` supports gradient, woven texture and interference patterns at an integer phase.
An independent reading controls lightness, and missing values retain their own state and
non-colour outline. `layerStudies` combines registered fields with premultiplied samples
in one display's linear primaries. It refuses incompatible grids and display spaces.
`pigmentPreview` provides a geometric RGB reflectance study with opaque swatches.
It is an approximation for editable art and carries no spectral measurements or print profile.

The linear Display P3 conversion uses D65 primaries with the sRGB transfer curve.
Run `node packages/field-colour/src/benchmark.ts` for repeated 64 × 48 field layering
with an exact output digest. The [composition matrix](../../bench/visual/README.md)
measures a fixed P3 patch and its conversion to sRGB in Canvas. Physical print and
device appearance depend on their measured profiles.
