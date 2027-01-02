# Creative compiler

Issue #207. Compile a validated VisualProgram to an editable Canvas, p5.js, static SVG or Three.js project. The compiler emits a deterministic source digest, line mappings for graph nodes and controls, and a separate target profile. SVG requires an explicit frame when a graph contains temporal or pointer inputs. The result names the static loss.

A Canvas project includes a fixed frame scrubber, an editable data module and a bounded operator kernel. p5.js and Three.js projects require separately reviewed standalone local vendor bytes signed off through a host-supplied digest verifier. The artifact status reports missing dependencies. The emitted Three.js subset uses an orthographic scene and standard mesh materials. Custom shader modules are outside v1.

```bash
node scripts/test.mjs packages/creative-compiler
```

Two original graphs per target run through the source emitter and syntax check. The tests verify a p5/Processing profile mismatch, stale vendor bytes and a three-way merge. An unrelated artist comment survives recompilation. An overlapping edit returns its file as a conflict. Restore the prior source snapshot to roll back. Execution and browser comparison require an approved profile.

The emitter uses fixed field order, so compiling the same graph after JSON interchange produces the same files and source spans. The dependency review callback receives the digest of the bytes that will be emitted. Re-entrant changes cannot substitute a different vendor file or graph. The three-way merge preserves insertions when a changed generated line has an unambiguous base match. It reports ambiguous alignment and overlapping edits as conflicts.

`verifyCompiledRecipe` recompiles the graph and checks file bytes, entrypoint, timing, seed, parameters and random streams against an existing ArtworkManifest v1. A re-sealed manifest with a changed parameter value fails despite identical source bytes. The result verifies reproducibility metadata. Artist judgment and runtime qualification remain separate.

## Opt-in Three.js GLSL

The host can set `shader: "flat-glsl/v1"` on the Three.js profile to emit an editable
`flat-shader.mjs` with fixed vertex and fragment shaders. This preserves the graph digest and
changes the target project digest. The material uses the existing typed palette and alpha, with the
same draw order. A different target or shader identifier is refused. No model-supplied shader text
enters the source. Reviewed Three.js bytes remain required. Shader compilation and appearance
on a qualified device need observed runtime evidence.
