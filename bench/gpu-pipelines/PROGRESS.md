# Shader and raster verification progress

This slice starts from GeneratedArt/model main at `d1752f4124abb2bc5ff45c8caf8b64e5a03d3f2a`.
The previous shader authoring and rendering work in merged PRs #284 and #288 supplies the
baseline browser lab, references and fixtures. Native kernel and browser-lane changes stay in
their existing directories. PR evidence binds observations to the reviewed branch head.

| Issue | Implemented                                                                                                                            | Remaining evidence                                                          |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| #26   | Fixture admission, finite comparison inputs and compiler/readback-guided repair for two syntax faults and a dropped noise octave       | Physical GPU precision, timing and independent review                       |
| #202  | Paired separable passes and two-frame feedback, pass-level receipts and allocation checks before opening the browser                   | Physical GPU resource trends and independent review                         |
| #268  | GLSL ES and WGSL texture, ray-marched SDF and integrated volumetric fields with analytic CPU comparison                                | Broader device and toolchain coverage and independent review                |
| #180  | Bounded integer raster kernels, versioned Rust CLI, independent Python and TypeScript comparisons and CPU timings                      | Full native release qualification and independent review                    |
| #187  | Paired browser runs across three resolutions and two workloads, software adapter fingerprints and independent Rust and Python CPU runs | Physical GPU or standalone native GPU, driver memory and independent review |

The first 32 × 24 ray-march run missed grazing intersections in both browser backends.
The maximum difference was 52 byte levels across 12 out-of-bound channel samples per backend.
A bounded sign-change search and local surface refinement replaced the original step rule.
The CPU oracle and predeclared two-byte tolerance were preserved.

Reproduce the Rust tests and comparisons from the [Rust README](../../native/rust/creative-core/README.md).
The [GPU pipeline README](README.md) provides the paired timing command and the opt-in browser tests.
Use `pnpm test bench/shaders bench/gpu-pipelines labs/shader-authoring` for focused checks and
`pnpm check` for the retained repository gates.

The available graphics adapter reports Chromium SwiftShader. There is no physical GPU device
in this environment. The general artwork isolation probe reports a missing namespace or VM boundary
and unavailable enforceable GPU isolation. The observed browser lane used the built-in synthetic
fixtures and Chromium’s own sandbox. The approved Drive folder was unavailable in the workspace.
