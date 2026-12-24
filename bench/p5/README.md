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

## Observed in the product

[`results/product-check.json`](results/product-check.json), from running the pinned template and renderer locally with `reference/product-check.mjs`:

1. The starter sketch declares `const stroke`, which hides p5's `stroke()`. It throws `stroke is not a function` and stays one color. Two runs agree, so a check that only compares repeats would accept it. Renaming the constant fixes it.
2. `$ga.preview()` in the template SDK dispatches a `ga:preview-ready` event. The capture worker waits for a `ga:preview` message, which was never sent.
3. The renderer answers only `/render`. A page's relative asset, such as `./src/sketch.js`, resolves to the renderer's origin and gets 404. This was tested against the worker function, not a deployment.
4. The renderer rejects the placeholder hash `0xpreview` with 400. The SDK would accept it as seed 0.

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
