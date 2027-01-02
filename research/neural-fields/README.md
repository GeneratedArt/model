# Neural field research

Issue [#229](https://github.com/GeneratedArt/model/issues/229). Run `pnpm test research/neural-fields`.
The Python fixture protocol keeps coordinate-to-colour, coordinate-to-density and state updates distinct.
A moving 3D density consumes time as a condition. A true four-spatial-dimensional field passes four spatial
coordinates. The authored Fourier and periodic baselines compare held-out interpolation, extrapolation,
masked patches, slope changes and replay. The periodic weights are manually fixed synthetic data.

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

## Matched field and state comparisons

Run `python3 -B research/neural-fields/src/paired.py` from the repository root. The frozen
`field-growth-pairs/1` workload uses 12 original scenes, seed 229 and a scene-level paired
95% bootstrap. Field queries include interpolated and unseen time intervals, masked spatial
patches, three independent view directions and a translated field with the same time. It
measures absolute density errors, edit response, local slope differences and a sampling
residual. Gridded growth uses two disconnected regions, a short rollout and a withheld longer
rollout. An editable decaying analytic front has a closed-form distance reference. It is
compared with diffusion and the existing fixed-weight growth rule. An edit adds a seed to one
region while the wall and the unrelated region are checked for leakage.

A worked artist control is increasing the horizontal translation in `field_cases` while keeping the
view and phase fixed. A counterexample is a model that derives density from viewing angle or joins
the two growth regions. The negative tests detect both even if other samples look plausible.
Restore the analytic front or analytic density and the original scene parameters to roll back.
The exact analytic fixtures validate the oracles and controls. These public targets do not establish
performance on new artwork families.

An approved periodic network or dynamic field can supply the field prediction port
(position, time, view, scene translation and artist edit).
A neural cellular automaton can supply the state prediction port (initial scalar state and number
of steps with the frozen mask). Trusted local callers must use the existing runtime supervision
and run only after independent admission approves the artifact, purpose, hardware and reservation.
Pass the per-scene measurements and an exact-artifact, runtime, workload and revision receipt to
`review_inference`. The external verifier must bind the scored predictions to local execution, resource
measurements, purpose, and current rights. Even a verified score can only request a reviewed
experiment. The report requires at least 15% relative error reduction above numerical noise,
enforced time and memory limits, repeatable output and intact view, edit, sampling and mask controls.

The measured CPU workloads are synthetic. Optional model adapters have no actual runtime or rights
evidence in this checkout. `insufficient-evidence` is the current decision for each learned method.
