# p5, Canvas and SVG replay

For [#24](https://github.com/GeneratedArt/model/issues/24). Replays a small synthetic work at the exact settings in its [ArtworkManifest](../../packages/artwork-manifest/README.md), records what happened, and lets `judgeReplay` say whether the artist's promise held. All results are synthetic. None says anything about artistic merit.

```bash
node bench/p5/src/cli.ts replay
```

Exit code 0 means every promise was kept, 1 that one was broken, and 3 that the run was blocked or inconclusive. `record` rewrites the manifests and reference pixels, which changes the promise, so review its diff.

## Works

| Work      | Uses      | Promise        | What it exercises                                                           |
| --------- | --------- | -------------- | --------------------------------------------------------------------------- |
| `still`   | p5        | frozen         | Token stream, separate `randomSeed` and `noiseSeed`                         |
| `drift`   | p5        | frozen         | Elapsed time and frame count, at frames 0, 1 and 30                         |
| `pointer` | p5        | interactive    | Nine trusted pointer events with a state digest after each                  |
| `type`    | Canvas 2D | bounded-visual | A synthetic font made of boxes, with reference pixels                       |
| `rings`   | SVG       | frozen         | viewBox user units against pixels                                           |
| `weather` | Canvas 2D | variable       | Unseeded clouds. Must vary over 32 viewings while two regions stay the same |

[`fixtures/manifests`](fixtures/manifests) holds a recorded manifest for each. Frozen promises cover Chromium 159.0.8154.112 only. Elsewhere different pixels are `inconclusive`, not a failure.

## What a replay records

- **Recipe as run.** Digests of the bytes that were served, not the bytes that were claimed.
- **Seeds.** The token hash, and which streams come from it. `streams.ts` states p5's `random` and one-dimensional `noise` independently, and both p5 versions match it.
- **Clock.** Controlled. Frame 0 is the settled page. A looping p5 sketch first draws at frame 1, so its frame 0 is blank and is listed in `uniformFrames`.
- **Surface.** Viewport, pixel ratio, canvas size and color space.
- **Fonts.** Each required family must be a loaded `FontFace`. `document.fonts.check()` is not used, because it is true for a family nobody declared.
- **Events.** The page must receive exactly the trace, as trusted events, or the run fails.
- **Outside inputs.** Unseeded randomness, wall clock, pointer and refused requests.

A run with a page error, even one the work itself suppressed, a lost graphics context, a missing file or font, or an undelivered event is `failed`, even if its pixels repeat perfectly. For a variable work this covers every extra viewing.

## The product's seed mapping

[`product-seed-vectors.json`](fixtures/product-seed-vectors.json) was produced by running the renderer's and the template SDK's own code from `GeneratedArt/website` at `363e142f`. It holds numbers only. Both agree with each other and with our model on nine hashes. Only the first eight hex digits matter, so two tokens can share a picture. They keep different token identities and recipes. That behaviour is recorded and not changed.

```bash
node bench/p5/reference/product-vectors.mjs <website checkout> --check
```

## p5 1.11.13 and 2.4.0

The three p5 works gave identical pixels and states in both. The 2.4.0 browser build also requested translated messages from a public CDN. The lab refused the request. A frozen work would need that switched off or bundled.

## Libraries

p5 is LGPL-2.1. It is an exact-pinned development dependency, installed from the registry. It is not vendored, bundled or copied into fixtures.

## Limits

- One browser engine on one Linux machine. Firefox and WebKit were not run.
- Works are small and use few p5 features. WebGL mode, `pixels[]`, images, sound and touch are not covered.
- p5's noise is checked against the formula in one dimension with default detail.
- Without Playwright and Chromium the browser tests are skipped with the reason `blocked`. A skip is not a pass.
- To roll back, remove `bench/p5` and its lockfile entries. Nothing depends on it.

The original pixel-tile suite compares Canvas, p5 pixels and SVG screenshots at DPR 1 and 2, while
recording the independent random and noise seed observations. A generated alpha image, synthetic
touch cancellation and WebGL orientation have their own measured checks. The retained browser suite
can run from `GART_RUN_RENDER_MATRIX=1 pnpm test bench/gpu-pipelines`.

### Timed cross-renderer replay

`inspectCheckpoints` renders the same original study with Canvas 2D, pinned p5 1.11.13 and
SVG. Five checkpoints capture the state before that frame's input is delivered. A trusted
pointer move, press, drag and release alter the accent while held. The independent reference
pins the accent position and every decoded pixel. Canvas and p5 use backing-buffer readback.
SVG reports DOM bounds separately and rasterizes its serialized markup through the browser.
Each format uses logical dimensions of 24 × 16 at DPR 1 and 2, and the matrix uses three new pages
per format and DPR. The existing pixel suite continues to check random/noise, alpha images,
WebGL orientation and synthetic touch.

Run the shared [composition matrix](../visual/README.md) for proof and replay.
At frame four a missing release keeps the accent at its drag position. A doubled scale
breaks the frame-zero comparison at DPR 2. Roll back by using the existing individual
replays and manifest paths.
