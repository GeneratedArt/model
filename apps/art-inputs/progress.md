# Data-to-art verification progress

Branch `codex/data-art-lineage` starts at `d1752f4124abb2bc5ff45c8caf8b64e5a03d3f2a`.
The [merged fixture baseline](https://github.com/GeneratedArt/model/pull/289) supplies the v1
envelope, deterministic studies and playback paths. The review PR gives the verified head SHA,
fixture digests, measured CPU times and exact-head GitHub checks.

| Issue                                                    | Follow-up                                                                                      | Open qualification                                                                        |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [#232](https://github.com/GeneratedArt/model/issues/232) | Bounded tabular and local projected Point inputs normalized through v1.                        | Geometry beyond local points and real provider schemas are outside these profiles.        |
| [#234](https://github.com/GeneratedArt/model/issues/234) | Per-control channels, explicit category codebooks and source-index annotations.                | Production visualization and live creative runtimes are outside the fixtures.             |
| [#236](https://github.com/GeneratedArt/model/issues/236) | Full simulated-hour coverage at declared clocks with bounded queues and epoch ordering.        | Physical device drift, live acquisition and full-hour waveform generation are unmeasured. |
| [#243](https://github.com/GeneratedArt/model/issues/243) | Gap-aware interpolation, chunked FFT, fixed-scale tapestry, recurrence and octave-mapped cues. | Physical measurement and listening qualification remain open.                             |
| [#250](https://github.com/GeneratedArt/model/issues/250) | File preview, quality report and scoped replay batches with repeatable stop and forget.        | External fetch and device providers stay unavailable.                                     |
| [#196](https://github.com/GeneratedArt/model/issues/196) | Strict decoded RGB input and fixed influence-mask receipts.                                    | Historical product rendering and parity remain unmeasured.                                |

Run `GART_RUN_DATA_RUST=1 pnpm test bench/split-locality` for both Python suites and the native
replay fixtures. See each owned README for editing and rollback. Source images and sound use
original synthetic inputs. The Drive mount exposed no research files. Independent review is
required before closing any issue.
