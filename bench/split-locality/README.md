# Split-locality conformance

Issue [#196](https://github.com/GeneratedArt/model/issues/196). Two independent routines render
a fixed-scale synthetic split plate and compare it with a declared per-index pixel strip.
The tests perturb every non-gap sample in both 12- and 21-split studies at 256 × 96 and 384 × 144
under identity and mirror transforms. A response requires foreground and changed pixels inside the
strip, with zero changes outside it. Global seed, palette, autoscaling, fabricated zero, shifted labels,
blank output and frozen response are negative controls. Missing rest semantics and undo digest are
tested through the candidate recipe.

Run `pnpm test bench/split-locality`, or enable Rust with `GART_RUN_DATA_RUST=1`.
Passing the synthetic reference leaves historical product compatibility and browser comparison
open. Restore the source fixture and prior graph for rollback.

`python3 -B bench/split-locality/qualify.py --count 21 --index 6 --mirror` emits a versioned
receipt for a seventh-split edit. Add `--frames before.ppm after.ppm` to measure a separately
decoded frame pair using the same fixed mask. The inputs use canonical binary P6 with three
header lines, selected frame size and exactly packed RGB. A blank candidate or any outside
change fails. The receipt identifies the reference recipe digests and keeps the product
qualification unmeasured. At the pinned platform revision, the v1 initializer derives
variation and palettes from recipe-dependent seeds. See the [v1 initializer](https://github.com/GeneratedArt/platform/blob/bf35b1cf53a734911f3187a6ccd0306240cf657c/workers/api/client/engine/v1/index.ts)
and [painter setup](https://github.com/GeneratedArt/platform/blob/bf35b1cf53a734911f3187a6ccd0306240cf657c/workers/api/client/engine/v1/painters.ts).

Run `python3 -B bench/split-locality/sensor_movie.py before.mov after.mov --tile 0` to compare
two synchronized synthetic performances at 384 × 216. The checker decodes RGB independently
and requires at least one changed frame in the selected tile and zero changed rows outside it.
Tile numbering starts at zero and follows row order. Use the same recipe when the experiment
changes a single source observation.
