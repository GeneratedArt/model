# Living pigment studies

[#227](https://github.com/GeneratedArt/model/issues/227) provides three bounded updates over an editable scalar grid. Use the [shared replay command](../algorithms/README.md#mathematical-art-studies) to render **Four Pigment States** and retain the numerical checkpoints before colour mapping.

| Update      | Inputs and limits                                                                                                                                                                                                          |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gray–Scott  | Two concentration channels; normalized lattice spacing; five-point Laplacian; diffusion, feed and kill per step. The explicit two-dimensional diffusion guard requires `D × dt ≤ 0.25`. Out-of-range fields fail the step. |
| Lenia-style | Unit-sum annular weights within a bounded cell radius; Gaussian growth around an editable center; bounded step size. Intentional saturation is counted per step.                                                           |
| Advection   | Externally supplied velocities in cells per time unit; backward sample with bilinear interpolation; independent dye values. Interpolation can dissipate patterns and the method does not enforce conservation.             |

Wrapping and clamped edges are explicit. The first two panels compare feed rates at equal duration and from the same seed. The third panel uses continuous growth. The fourth injects a portion of the reaction field into a prescribed rotational flow. Replay at frame 0, 16, 32, 64 or a chosen frame up to 144. The exported fields preserve pause points, original arrays, per-frame diagnostics and resolved pigment values. The brush supports bounded masks, separate from the palette.

Diagnostics distinguish active, frozen, saturated, extinct and unstable states. Coverage is the fraction above 0.15. Spatial frequency is the largest non-DC axis Fourier bin in cycles per cell, or unavailable for a constant axis. Artist-facing colour ramps have no role in the update. The implementation uses CPU floats with synthetic inputs. Physical fluid simulation and GPU comparison are outside this evidence.

The reference suite includes a one-cell calculation, normalized constant convolution, exact wrapped translation and a known striped field. Aliased channels, nonfinite state and invalid diffusion steps fail. Revert the linked study change to roll back.

[Reaction–diffusion](https://www.karlsims.com/rd.html) · [Continuous cellular automata](https://arxiv.org/abs/2005.03742) · [Semi-Lagrangian method](https://graphics.stanford.edu/courses/cs448-01-spring/papers/stam.pdf)
