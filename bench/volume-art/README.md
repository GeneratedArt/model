# Evolving volume studies

Issue [#226](https://github.com/GeneratedArt/model/issues/226). Run `pnpm test bench/volume-art`.
A bounded scalar grid has independent XYZ spacing, a validity mask and an explicit time tick.
Analytic fixtures cover a slab, nested shells, Gaussian fog and a moving density pulse. CPU rays use
trilinear sampling and premultiplied front-to-back compositing with physical step-length correction.
A density 0.65 slab over 1.4 metres at gain 2 yields alpha about 0.838. A missing sample yields an
incomplete observation. Halving the step is checked against the analytic integral.

Bricks carry a one-plane overlap and support cancellation. Grid and ray budgets precede allocation and
integration. The slice atlas remains available without GPU qualification. GLSL and WGSL sources receive a
bounded physical interval and a filterable 3D texture through the declared uniform layout. The shader
sources need a qualified host and independently captured outputs. Restore the field tick, clipping plane
and transfer settings to undo a change.
