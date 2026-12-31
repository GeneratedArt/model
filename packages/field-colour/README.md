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
