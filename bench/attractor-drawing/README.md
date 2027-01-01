# Attractor drawing

[#223](https://github.com/GeneratedArt/model/issues/223) provides bounded flame, Hénon and Lorenz studies. Use the [shared replay command](../algorithms/README.md#mathematical-art-studies) to produce the original examples.

- **Silk Exposure** uses an original set of weighted affine maps and three variations. Warmup, crop, transform weights and sample count change the sampling. Exposure, opacity and palette affect display after accumulation. Both the 25,000-sample reveal and the 200,000-sample still use the same logical lane streams. The density uses unsigned 64-bit counts and sums of the selected transform index. Reduction checks for overflow before changing the destination array. Logical lane order does not affect the result. The sample renderer executes lanes serially.
- **Ribbon and Return** is an editable contact sheet of two Lorenz camera angles and two ribbon widths, with a Hénon trace beneath. The camera, crop and width are editable. A projected, transported normal sets ribbon width perpendicular to the local tangent. Lorenz uses fixed-step RK4 with explicit burn-in and sampling stride. Early checkpoints are checked against the existing Taylor-series oracle. The late check compares occupancy histograms against a state rounded to float32 at each step. Chaotic point-by-point agreement over long runs is unavailable.

The tests cover contractive warmup, swapped transform weights, order-independent accumulation, overflow, black density, bounded traces and an opacity-independent trajectory. The flame cohort rejects constant and empty output. Visibility and density measure coverage of a synthetic fixture. Visual quality needs artist review.

Revert the linked study change to roll back. The evidence reports time, crop retention and usable density for both budgets. [Fractal flame paper](https://flam3.com/flame_draves.pdf)
