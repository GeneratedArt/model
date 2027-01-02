# Shader diagnostics

For [#26](https://github.com/GeneratedArt/model/issues/26). Runs small committed shaders in WebGL2, and experimentally in WebGPU, and compares every value with the same function computed on the CPU. The question is always the same: did it run, and if not, or if the numbers are off, why?

```bash
node bench/shaders/src/cli.ts
```

It prints the capability matrix, comparisons and timings. `record` saves them to a file named after the kind of adapter, here [`results/software-chromium.json`](results/software-chromium.json).

**Only shaders in [`fixtures/shaders`](fixtures/shaders) can run.** The runner takes a name, not source text, because a draw cannot be interrupted once a driver has it. Unknown shaders belong in the isolated runner ([#17](https://github.com/GeneratedArt/model/issues/17)).

## Outcomes

| Outcome                                   | Meaning                                                                    |
| ----------------------------------------- | -------------------------------------------------------------------------- |
| `match`                                   | Every value within the stated tolerance. See below                         |
| `numeric_drift`                           | It ran and the numbers differ. The largest difference is given             |
| `non_finite`                              | Infinity or NaN, counted apart from drift                                  |
| `compile_error`, `link_error`             | The shader is wrong. The log and line are kept                             |
| `uniform_error`, `texture_error`          | The inputs are wrong: unset, unused, misspelled, the wrong type or missing |
| `unsupported`                             | The machine lacks something the job declared. Checked before compiling     |
| `context_lost`, `over_budget`, `gl_error` | The run ended early                                                        |

WebGL silently ignores a misspelled uniform and reads an unset one as zero, and WebGPU does not check what is in a buffer. Both are errors here in either API.

## Shaders

| Shader            | Shows                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| `gradient`        | Pixel centers, and that WebGL counts rows up while WebGPU counts them down                        |
| `value-noise`     | A field on an integer hash. It matches the CPU in both APIs and for 32 seeds                      |
| `sine-hash`       | The common `fract(sin(…) * 43758.5453)` hash. Its value depends on how exact `sin` is. See below  |
| `half-precision`  | What 16-bit rounding would do to a coordinate                                                     |
| `fbm`, `fbm-fast` | A plain version and an optimized one that must give the same values. Dropping an octave is caught |
| `texture`         | sRGB decoding against raw data                                                                    |
| `divide`, `heavy` | Division by zero, and work that exceeds a budget                                                  |

**Tolerance.** It is 2 × 10⁻⁶, except for noise, where rounding the position costs more as the scale grows: 10⁻⁶ + 4 × 10⁻⁷ · scale, and twice the second term for `fbm`. At scale 50 the fixed limit would reject correct WebGL output. The bound assumes correctly rounded division, so a GPU that divides less exactly could exceed it.

**The sine hash.** The double-precision reference is not a fair comparison for it, because rounding the argument alone changes most values. So it was also compared with a single-precision version. An error of one unit in the last place of `sin` moves a value by less than 0.01. A hypothetical error of 2⁻¹¹ can move values by much more. It is an illustration of sensitivity. On this renderer `sin` is off by up to 0.001, for arguments up to about 13,000, and 97% of values differ from the single-precision version by more than 0.01.

**For artists:** the sine hash gives a different picture wherever `sin` is much less exact. Use an integer hash for work that must look the same everywhere. If the difference is welcome, declare the work variable.

## Capability matrix

Chromium 159.0.8154.112 on 24 December 2026, all software rendered by SwiftShader.

| Configuration           | WebGL2      | GPU timer   | WebGPU                      | Fallback order                |
| ----------------------- | ----------- | ----------- | --------------------------- | ----------------------------- |
| Default options         | yes         | unavailable | unsupported, no adapter     | WebGL2, CPU reference         |
| Software WebGPU options | yes         | available   | available, fallback adapter | WebGPU, WebGL2, CPU reference |
| 3D APIs disabled        | unsupported | none        | unsupported, no adapter     | CPU reference                 |
| Hardware GPU            | **blocked** | **blocked** | **blocked**                 | No hardware adapter here      |
| Firefox, WebKit         | **blocked** | **blocked** | **blocked**                 | Not installed here            |

The CPU reference is the offline fallback. It covers the five shaders with a formula in `src/reference.ts`, and its pictures are labelled `cpu-reference`, never as GPU output.

This engine reports 10 bits for `mediump` and then computes at full precision. A precision fault that appears on a phone will not appear here, which is why `half-precision` rounds on purpose.

## Time, memory and loss

- **Frame time** is wall time around a draw and a one-pixel readback, as median and 95th percentile over at least 20 warm frames. At 512 × 512, `fbm` took 6.1 ms and 7.3 ms, and `fbm-fast` 3.8 ms and 5.1 ms, in the recorded run with default options on a shared 4-core machine.
- A context lost during the measurement gives `context_lost` and no times.
- **GPU time** comes from the timer extension if there is one. On this machine it times a software renderer, so it says nothing about a GPU. A missing, interrupted or zero reading is `unavailable` with a reason, never 0.
- **Memory** is an estimate from the sizes requested.
- **Budget.** A growing tile predicts the cost of a full frame. Work that would not fit is refused before its first full frame. A second deadline outside the page covers a stuck driver.
- **Loss.** After a lost context or device, the same job gives the same values on a new one.
- **Cleanup.** Live WebGL objects return to their starting count after success and after failure.

## Limits

- Session 2 reviewed the tolerance and the sine-hash claim at `a29be5c`. Both were corrected and the corrections are not yet reviewed. Session 1 reviewed the browser code at `fdf3eef`, and those fixes are not yet reviewed.
- The normative sine error bound remains unknown in this lab. The [WGSL accuracy section](https://www.w3.org/TR/WGSL/#accuracy-of-built-in-functions) is the source to pin for a verified claim.
- No hardware GPU, phone, Firefox or WebKit result exists. Performance on real devices is unknown.
- WebGL2 and WebGPU here share one software rasterizer, so their exact agreement is weak evidence. The CPU comparison is the independent one.
- Fragment shaders only. No compute shaders, vertex displacement, blending or multisampling.
- Results are synthetic and support no claim about any artwork.
- To roll back, remove `bench/shaders` and its lockfile entry. Nothing depends on it.

## Fixture repair

`repairShaderFixture(lab, "glsl-compile-typo")` captures the compiler diagnostic, records the
one-line replacement with source digests, then compares a fresh render with an independent CPU
reference. `wgsl-compile-typo` exercises the WGSL diagnostic and `glsl-dropped-octave` demonstrates
a shader that compiles while losing visual detail. A missing compiler, a fault that fails to
reproduce or a repair that still drifts has its own outcome. The paired benchmark runs all three.

This lane admits checked-in shader text and enumerated test faults. Other shader sources and
vertex overrides are refused before browser evaluation. Output and input texture sizes are
bounded, and the fixture page is retired if an operation exceeds its outer deadline.

For the built-in syntax repair examples, a driver diagnostic must now identify the exact line of
the reviewed edit in the known source. The repaired shader still has to match the independent
readback. Unknown or unrelated diagnostics leave the repair pending. Browser timing may return
unavailable when query support is missing or the device reports disjoint timing.
