# Visual evaluation

Owned by [#27](https://github.com/GeneratedArt/model/issues/27). Compares rendered artwork with a known reference and says what differs and where. It never gives an artwork a score.

Each dimension has its own result. None is folded into another.

| Dimension   | Question                                              | Not a pass when                                                         |
| ----------- | ----------------------------------------------------- | ----------------------------------------------------------------------- |
| Technical   | Did it run as its specification requires?             | `not_run`                                                               |
| Integrity   | Is the delivered file sound?                          | Damaged, truncated or unsupported                                       |
| Geometry    | Same size and position?                               | Another size, or the whole image moved                                  |
| Pixels      | Which connected areas changed?                        | Too many pixels, or one area too large                                  |
| Perceptual  | Is local structure the same (SSIM, mean and worst)?   | Below either limit                                                      |
| Color       | How far apart are the colours (CIEDE2000)?            | `not_valid` unless both images are sRGB or untagged. That is not a pass |
| Animation   | Do declared checkpoints match, on time?               | Missing, drifting or frozen                                             |
| Performance | Startup and slow frames against a declared budget?    | `not_measured`, `not_comparable`                                        |
| Human       | Do two blinded people agree that intent is preserved? | `pending`, `disagreed`, `vetoed`                                        |

An artist's veto always stands. Preference is recorded and never counted as correctness.

```bash
node bench/visual/src/cli.ts compare reference.png candidate.png
node bench/visual/src/cli.ts calibrate
node bench/visual/src/cli.ts matrix
```

## Rules

- Images are compared after decoding, so re-encoding the same picture passes. The decoder takes 8-bit, non-interlaced PNG and refuses everything else, including chunks that are repeated or out of place.
- Limits are declared first and pinned by digest. Images of different sizes are not resized to fit.
- A reference changes only when a person who did not propose it approves that exact image and colour profile.
- Software rendering is never compared with a hardware budget.

## Measured on 24 December 2026

Synthetic images only, in one Linux container.

- **Calibration:** with `SAME_PLATFORM` limits, 0 of 100 pairs with rounding noise raised an alarm (95% interval 0 to 3.7%). All eight kinds of seeded defect were caught in 100 of 100 trials each. The defects are easy to see, and the same person chose defects and limits, so this does not predict accuracy on real artwork.
- **Chromium 159:** ten captures of each of three pages were identical. Graphics were software-rendered.

## Not measured

- Firefox and WebKit are not installed here, so there is no cross-browser result and no cross-browser limit.
- No hardware GPU, GPU memory or CPU time.
- No person has reviewed anything. The `SAME_PLATFORM` limits are a proposal that needs an owner's approval.
- No real artwork. That needs the artist's permission first.
