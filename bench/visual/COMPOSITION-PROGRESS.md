# Composition and colour progress

The base is GeneratedArt/model main at `d1752f4124abb2bc5ff45c8caf8b64e5a03d3f2a`.
Merged PR #288 supplies the baseline replay, geometry and colour tools. The paths used
here were scoped on [#2](https://github.com/GeneratedArt/model/issues/2#issuecomment-8238141926).
GitHub PR evidence binds observations and checks to the branch head.

| Issue | Implemented and exercised                                                                                                                            | Remaining evidence                                                              |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| #24   | Canvas, p5 and SVG timed replay, three repeats at two DPRs, lost release and double-scale diagnostics                                                | Wider browser and platform matrix                                               |
| #25   | Independent shadow, PBR environment, mipmap and post-processing probes with one decoded BC1 block                                                    | Hardware and wide-gamut presentation; other compressed formats                  |
| #27   | PNG profile validation, optional appearance matte, localized exact regressions and independent SVG references                                        | Cross-browser and physical-device observations; two independent human judgments |
| #211  | Layered SVG, balance/rhythm/density/hierarchy controls, type accent headroom, stroke-inclusive proofs and 600 DPI tiled and whole-frame verification | General font shaping, ICC print proof, physical print verification              |
| #218  | Editable palette schemes, moving and data-driven fields, linear layering, reflectance preview and independent P3 conversion evidence                 | Spectral pigment data and profiled output                                       |

The first run revealed a double p5 startup and random blob identifiers in the SVG capture path.
The corrected fixture starts one instance and uses a deterministic markup URL. It retains
the original pixel references and still detects both injected replay faults.

Synthetic artwork was authored for these checks. Chromium reported a software adapter.
Firefox, WebKit and physical GPU/display qualification were not available in the observed lane.
The authorized Drive folder had no accessible files in this workspace. The branch does
not change repository-wide manifests, CI or production code. Independent review of the
tested SHA is pending.
