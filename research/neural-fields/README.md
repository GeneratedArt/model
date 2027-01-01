# Neural field research

Issue [#229](https://github.com/GeneratedArt/model/issues/229). Run `pnpm test research/neural-fields`.
The Python fixture protocol keeps coordinate-to-colour, coordinate-to-density and state updates distinct.
A moving 3D density consumes time as a condition. A true four-spatial-dimensional field passes four spatial
coordinates. The authored Fourier and periodic baselines compare held-out interpolation, extrapolation,
masked patches, slope changes and replay. The periodic weights are manually fixed synthetic data.
View-conditioned and artist-edit observations remain explicit gaps.

An exact model, reviewed local runtime, output rights and separate device reservation are prerequisites
for any real periodic network, dynamic field or neural cellular automaton experiment. The decision gate
requests reviewed experiments only at 15% measured improvement or higher, after independent qualification.
A constant field is reported separately from interpolation errors. Invalid coordinates, non-finite outputs
and disconnected state inputs are refused. Restore the analytic baseline and frozen domain to roll back.

[SIREN](https://www.vincentsitzmann.com/siren/) · [D-NeRF](https://arxiv.org/abs/2011.13961) · [Growing Neural Cellular Automata](https://distill.pub/2020/growing-ca/)

**Continuity Plate** and its receipt compare authored analytic, Fourier and fixed periodic fields. The control audit queries held-out views, compares the response to a spatial edit against a closed-form target, and measures a local sampling residual. It also checks replay and the unaffected side of a disconnected state mask. It rejects view leakage, an ignored edit, aliased samples and constant or nonfinite output.

```bash
pnpm test research/neural-fields
python3 -B research/neural-fields/src/study.py /tmp/continuity-plate
```

The inference admission record checks artifact identity, usage rights, runtime, reservation and independent review as separate inputs. A valid declaration remains insufficient evidence for promotion until an actual model is independently measured. The study loads no weights and runs no training.
