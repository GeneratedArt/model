# Three views of an original courtyard

Issue [#244](https://github.com/GeneratedArt/model/issues/244). The source plan names the same objects
used by the one-point study, a progressive window and the selected planes of three projections.
Editable parameters include horizon, window width, viewing direction and pace, camera count and
selected planes. The tests verify convergence, far-first ordering, behind-camera refusals, reversal,
object identity and the independent continuation of artist controls.

Projection and progressive viewing are modern implementations. The source receipt keeps the Chinese
handscroll context and the Cubism multiple-viewpoint article as explicit research leads. It identifies
what the checked sources support, including the scope of any catalogue association. The drawing is
an original comparative study.

Run `python3 -B labs/viewpoint-studies/studio.py --output /path/to/new-study`. Use `--context-free`
to generate the same diagrams with empty citation traces. Run `python3 -B labs/viewpoint-studies/test_studies.py`
for validation. Restore the earlier view parameters for undo.

## Shared replay and comparative evidence

```sh
python3 -B labs/viewpoint-studies/comparative.py --output /path/to/first-replay
python3 -B labs/viewpoint-studies/comparative.py --recipe /path/to/first-replay/recipe.json --output /path/to/second-replay
python3 -B labs/viewpoint-studies/test_comparative.py
```

The version 1 recipe synchronizes the courtyard aperture and layout and craft inputs by
`sample`. It also controls the forms and still-life instruction score. Save the original JSON
before editing so that every study can be replayed and rolled back. The bundle contains
editable SVGs, OBJ meshes with a shared material palette, a frame timeline and a receipt
with geometry measurements, reference states and artifact digests.

Try `view.reverse` with `sample: 0` to see the last aperture region without changing the
one-point horizon or camera angles. `view.depthOrder` also supports `near-first-study`
as a counterexample for painter ordering. Overlapping source footprints are rejected by the
occlusion exercise. The held-out courtyard uses the same algorithms with different object sizes
and positions. Grayscale views preserve projected geometry and palette luminance.

The viewing window uses the fixed depth coordinate and the selected planes use schematic
orthographic projections. The citation trace preserves the specific handscroll and Cubism
research leads. Run with `--context-free` to remove contextual influence or
`--withdraw-source <public-source-id>` to suppress the affected observations.
