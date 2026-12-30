# Creative compiler

Issue #207. Compile a validated VisualProgram to an editable Canvas, p5.js, static SVG or Three.js project. The compiler emits a deterministic source digest, line mappings for graph nodes and controls, and a separate target profile. SVG requires an explicit frame when a graph contains temporal or pointer inputs. The result names the static loss.

A Canvas project includes a fixed frame scrubber, an editable data module and a bounded operator kernel. p5.js and Three.js projects require separately reviewed standalone local vendor bytes signed off through a host-supplied digest verifier. The artifact status reports missing dependencies. The emitted Three.js subset uses an orthographic scene and standard mesh materials. Custom shader modules are outside v1.

```bash
node scripts/test.mjs packages/creative-compiler
```

Two original graphs per target run through the source emitter and syntax check. The tests verify a p5/Processing profile mismatch, stale vendor bytes and a three-way merge. An unrelated artist comment survives recompilation. An overlapping edit returns its file as a conflict. Restore the prior source snapshot to roll back. Execution and browser comparison require an approved profile.
