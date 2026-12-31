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
