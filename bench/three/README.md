# Three.js validation

For [#25](https://github.com/GeneratedArt/model/issues/25). Checks Three.js 0.188.0 pages against transforms, projections and colors computed without Three.js. All scenes are synthetic. A pass is a technical result about these scenes, not a judgement of a work.

```bash
node bench/three/src/cli.ts
```

It prints the measurements. Adding `record` rewrites the manifests, reference frames and [`results/software-chromium.json`](results/software-chromium.json).

## Scenes

| Scene        | Checked against                                                                                      |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| `transforms` | World matrices of three nested nodes, the camera and projection, and twelve marks within one pixel   |
| `swatches`   | Nine colors: hex, linear, color and data textures, lit, brighter than white, untoned and transparent |
| `motion`     | Two marks on a keyframed, turning bar at frames 0, 15 and 45                                         |
| `lifecycle`  | Live WebGL objects over ten load, resize, render and dispose cycles                                  |

[`src/expected.ts`](src/expected.ts) repeats the numbers in the scene files on purpose. If both read one source, a wrong number would agree with itself.

**How independent it is.** The expected values use no Three.js code, and rotations and projections are derived separately. The tone-mapping constants are not independent: they restate the published Reinhard and ACES fits, with the exposure factor of 0.6 that Three.js chose. Agreement shows that the pipeline applies them, not that they are right.

**Colors** are compared after stating the spaces: work happens in linear light with sRGB primaries, output is 8-bit sRGB. The limit is one step in 255. No tone mapping, Reinhard and ACES filmic were checked.

## Faults that must be caught

Each is one edit to a scene, and an edit that matches nothing is an error. Reference frames are in [`fixtures/references`](fixtures/references).

| Fault                   | What gives it away                                             |
| ----------------------- | -------------------------------------------------------------- |
| Wrong rotation order    | Eleven marks move. The turned node's own origin does not       |
| Double color conversion | Only the color texture is wrong, by exactly one extra encoding |
| Missing texture         | The run fails with `file_missing`, whatever was drawn          |
| Stale resize            | All twelve marks miss after the page changes size              |
| Missing `dispose()`     | Textures, buffers or framebuffers grow each cycle              |

A lost graphics context ends the count with an error and makes a scene `failed`, because a lost context creates nothing and reports nothing.

The tolerance of a replay is a share of the pixels a scene draws, not of the canvas, so in these scenes a missing mark breaks the promise. Over a gradient or photograph a small one might not.

Live objects are counted by watching WebGL create and delete calls, so the library's own counters are not taken on trust.

## Three renderers

The swatches were also drawn by Three.js's newer `WebGPURenderer`, on WebGPU and on its WebGL2 fallback. Eight of nine agree with the model. The transparent white square does not: the classic renderer blends encoded values and gives 127, and the newer one blends in linear light and gives 188. **A work with transparency can change when it moves between them.**

The newer renderer falls back to WebGL2 without being asked, so the backend that ran is part of the result.

## What is not known

- **No hardware GPU was used.** Every result comes from SwiftShader, a software adapter, on Chromium 159. The environment is recorded as `software`.
- GPU time and GPU memory are `unavailable`, never zero. There is no timer extension here and WebGL does not report memory.
- Without WebGL2 a run is `unsupported`. Without a WebGPU adapter it is `unsupported`, and if WebGPU draws nothing visible it is `blocked`.
- Shadows, environment maps, physically based materials, post-processing, mipmapping, compressed textures and wide-gamut output are not covered.
- Three.js names every object with `Math.random`. Those calls are told apart by the calling function's name, which needs the unminified build.

Three.js is MIT. It is an exact-pinned development dependency, installed from the registry and not vendored or copied into fixtures. To roll back, remove `bench/three` and its lockfile entries.

The instancing fixture uses three measured landmarks and one draw call. A displaced amber instance
fails its own geometry probe. The compatibility calculation preserves both compositing transfer
predictions and indicates when switching backend requires an artist decision. The opt-in fixture
command is `GART_RUN_RENDER_MATRIX=1 pnpm test bench/gpu-pipelines`.

### Material stages

`inspectMaterialStages` uses Three.js WebGL2 and reads linear-sRGB render targets. A directional
occlusion control darkens one ground sample and leaves the matching lit sample unchanged.
A generated red/blue texture distinguishes nearest sampling from its averaged mip level.
A second rendering pass exercises explicit linear arithmetic. A constant-radiance environment
illuminates a metallic roughness probe. The BC1 case decodes one original RGB565 block if the
extension is present and emits an explicit unsupported outcome otherwise.
The proof reports the browser, Three revision, adapter and available compressed texture extensions.

The [composition matrix](../visual/README.md) measures these stages alongside a separate
Display P3 Canvas probe. Canvas readback verifies conversion in the browser implementation.
Physical display output and a Three.js wide-gamut presentation pipeline require separate
evidence. The existing ten-cycle lifecycle test and classic/new renderer compositing
comparison remain the authoritative tests for those paths.
