# Processing Java and py5 targets

Issue [#266](https://github.com/GeneratedArt/model/issues/266). Run `pnpm test labs/processing-targets`.
`emitDesktop` accepts a validated VisualProgram v1 and a pinned Processing Java (4.4.10)
or py5 module (0.10.8a0) target. For the portable rain currents fixture it emits a readable
`.pde` or `.py` project, named controls with bounds and units, and source lines mapped to the graph.
The host uses P2D and density one. R resets the frame origin and S requests a bounded-size PNG
at the sketch's local `frame.png` path. The pure evaluator accepts normalized pointer samples.

The port plan blocks unsupported graph nodes and the emitter blocks an unpinned version.
The fixture has one canvas and local generated geometry. Additional assets, offscreen surfaces,
Processing preprocessing and both display runtimes require qualified host evidence.
Use the mapped node and diagnostic kind to locate a narrow change. Restore the prior
VisualProgram and project digest to undo generated changes.

The two numerical kernels are checked-in source shared by the desktop emitter and the original
fixture probes. The Java host normalizes pointer coordinates in double precision before the draw
boundary. The fixture review flags misplaced settings, device pixel density drift, foreign p5.js
calls and reseeding in draw. The sketch lifecycle and renderer export require a qualified
P2D display host.

Run `node bench/creative-portability/src/desktop-observed.ts` to build and execute the emitted
numerical bodies for six original projects. The command uses a plain local Python interpreter and
the JDK source launcher. Ordered point and raster comparisons use the existing independent
portability reference. The Python and Java graphics hosts must also run before qualifying the
py5 and Processing targets.
