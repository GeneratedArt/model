# Shader authoring

Issue [#268](https://github.com/GeneratedArt/model/issues/268). Run `pnpm test labs/shader-authoring`.
`authorShader` emits GLSL ES 3.00 and WGSL sources, draw-stage source ranges and a host binding adapter.
The four paired effects are gradient, distance contour, displacement and feedback. GLSL transforms
lower-left fragment coordinates to the top-left reference basis. The host supplies a linear RGBA
colour and an explicit uniform frame number.

`packUniforms` writes the 32-byte scene record. The viewport starts at byte 0, phase at 8, gain at
12 and colour at 16. A 96 × 64 compute field needs 12 × 8 workgroups and a 24,576-byte storage buffer.
WebGL compute is blocked. Feedback needs a previous-frame texture and separate output texture.
Binding diagnostics localize invalid alignment, stale frames, zero-sized or oversized surfaces,
lost context and texture aliasing. Viewports are limited to 1,048,576 pixels.

The caller supplies the qualified browser context, pipeline and render targets. The CPU oracle
checks selected field samples. Compiler receipts and output comparisons remain separate.
Restore the previous module digest and rebind its corresponding manifest to undo an edit.

## Procedural fields

Use `authorShader("wgsl", "raymarch")` for a sphere sampled along orthographic rays. Up to 32
samples find the first signed-distance crossing and 16 bisections refine it. The center at unit
gain uses the input colour and a corner has zero RGB. The CPU oracle verifies an analytic surface
intersection. `volume` integrates a radial density in 32 steps and uses a closed-form CPU integral.
`texture` selects a deterministic woven band using integer arithmetic, with phase shifting its
pattern. Each profile returns GLSL ES and WGSL source and the shared 32-byte scene layout.

Use `bindingDiagnostics` before binding. For example, a 512 × 512 ray-marched field exceeds
4,194,304 field evaluations and reports `field_evaluation_budget` at the fragment stage.
The local [paired runner](../../bench/gpu-pipelines/README.md) compiles and renders
the three closed field profiles at 32 × 24. It compares all linear RGBA8 channels to the CPU
reference with maximum per-channel tolerances of one byte for texture and two bytes for ray
marching and volume. Target-specific math may vary near a silhouette or a quantization boundary.

The paired field runner in `bench/gpu-pipelines` records technical RGBA8 digests and the first channel
outside tolerance in top-left row order. The repair lane in `bench/shaders` checks compiler locations
before applying any reviewed fixture edit and requires fresh independent pixel evidence to accept it.
