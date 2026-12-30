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
