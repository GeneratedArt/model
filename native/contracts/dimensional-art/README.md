# Dimensional artwork companion

Issue [#216](https://github.com/GeneratedArt/model/issues/216). Run `pnpm test bench/four-space/test/recipe.test.ts`
or `pnpm test bench/four-space`. The v1 companion describes named space, time and data axes, physical units,
a metric, a projection or section, bounded ports, seed streams and clocks. It binds to the original recipe
digest. ArtworkManifest v1 readers can continue reading their current bytes. The companion reports the axis,
field, audio clock and section information those readers cannot preserve.

A four-dimensional shape declares X, Y, Z and W. A moving 3D volume declares X, Y, Z and a separate time
axis. Audio-only fixtures declare a sample clock and channel ports without a viewport. At 30000/1001 fps,
sample boundaries use exact integer arithmetic with a rational 48 kHz clock. A swapped axis, malformed
clock, unknown field or excessive lattice is refused before allocation.

Edit the declared lattice, viewport or seed streams and revalidate the companion. Roll back by restoring
the earlier recipe digest and companion together.

The geometry port must use the declared canonical spatial order. Malformed JSON container types are refused with contract errors. Stereographic views record a signed W pole and clipping distance. The companion reports the pole as a loss when exported through ArtworkManifest v1. The existing v1 schema and golden records retain their bytes.
