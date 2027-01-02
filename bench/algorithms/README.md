# Generative mathematics and variation oracles

Owned by [#22](https://github.com/GeneratedArt/model/issues/22). Seventeen tasks that ask whether an algorithm behaves correctly, not whether it draws something. Each has a written contract, an oracle, a working implementation and at least three wrong ones.

- [`docs/methods.md`](docs/methods.md) — every method: rule, domain, expected behaviour, limits and what an artist can vary.
- `src/library/` — reusable generators for synthetic fixtures.
- `src/tasks-*.ts` — contracts, oracles and seeded defects.
- `reference/make_vectors.py` — reference values in other arithmetic: big integers, exact fractions, fixed point and 50-digit decimals.

## Judge an implementation

Export a function named after the task, or a default object keyed by task ID.

```bash
node bench/algorithms/src/cli.ts --contracts
```

```bash
node bench/algorithms/src/cli.ts --module path/to/candidate.ts --task delaunay
```

Outcomes are `pass`, `fail`, `timeout` and `error`. Every failed rule comes with a counterexample. Each candidate runs in its own process with a time and memory limit. **That process is not a sandbox**, and code that sets out to cheat can forge its own verdict with a line or two, because it shares memory with the oracle. A pass from code nobody has read is not evidence. Run code you have not read only in the isolated runner ([#17](https://github.com/GeneratedArt/model/issues/17)).

## Variation

Tasks with a seed use 32 public seeds and report distinct results, repeats and the number of repeats chance would give. By default two seeds must not give the same work. `--fixed` says sameness is deliberate, so a constant composition can pass. A count of distinct results says nothing about quality.

## Private seeds

For held-out evaluation, keep a JSON array of at least 32 seeds outside the repository and pass `--seeds`. Failed rules are still named, but counterexamples are withheld because they can reveal a seed. The report includes a digest of the seed list, so add a random extra seed if the rest could be guessed. The contracts, oracles and reference code are public, so private seeds protect only against answers fitted to the public ones. They do that where the oracle derives its checks from the seeds: the two exact algorithms are recomputed in BigInt, and point sets, boards, boxes and graphs vary in size. Tasks without a seed, such as `escape-time`, use fixed inputs and gain nothing from private seeds.

## Limits

- One session wrote the library, the oracles and the Python references. They are independent in method, not in authorship. Session 2 reviewed the oracles at `a29be5c` with its own candidates. Ten wrong ones passed and two correct ones failed. All twelve are now covered by tests, and those fixes are not yet reviewed. Session 6 then reviewed the same commit and found seven wrong ones that pass, and at `6699827` four more. All are now covered. Session 1 found five more at `fdf3eef`, also covered now. The L-system check for building too early goes by the engine's own error, so code that catches that error and throws another passes. Any fault that starts beyond the sizes and lengths tried here still passes: streams of 20,000 draws, boards of 122 cells a side, tours of 84 stops. More gaps are likely.
- `poisson-disk` checks spacing and coverage, not arrangement. A regular hexagonal grid with a random offset passes.
- Statistical checks use bounds of about one false alarm in 100,000 or rarer per seed set. They detect gross faults, not subtle bias.
- Only V8 and CPython were compared. `Math.sin`, `Math.log` and similar may differ in the last digit in other engines, so equal output across browsers is not promised for methods that use them.
- [`results/`](results) holds CPU timings from one machine. They are context, not thresholds.

To roll back, revert the commit that added this package.

## Mathematical art studies

The version 1 [method catalogue](reference/study_catalog.py) exposes fourteen offline Python methods by stable ID. A caller can use `catalog()` for metadata and `study(id)` to select the built-in function. Unknown IDs fail closed. Add `bench/algorithms/reference` to the Python module path and use the owning study's typed parameters. The catalogue only dispatches trusted local functions.

```bash
python3 -B -m unittest discover -s bench/algorithms/reference -p test_art_studies.py
python3 -B bench/algorithms/reference/render_art_studies.py /tmp/mathematical-art
python3 -B bench/algorithms/reference/render_art_studies.py /tmp/mathematical-art-edit \
  --recipe /tmp/mathematical-art/recipe.json
```

The output path must be new. Edit the saved version 1 recipe to change the seed, palette, zoom, slice phase, exposure, camera, scale, ornament, checkpoint or feed. The same recipe and runtime reproduce the figures and pre-display field data. Timing and memory observations can vary. The receipt records the revision, data and figure digests, method versions and synthetic evidence status. Existing assertions and candidate benchmarks under #22 remain in place.

- [Fractal space](../fractal-space/README.md)
- [Attractor drawing](../attractor-drawing/README.md)
- [Nonperiodic design](../nonperiodic-design/README.md)
- [Living patterns](../living-patterns/README.md)
- [Progress and verification](math-art-progress.md)

## Composable mathematical studies

Use `selectMathMethods` with an approved creative direction, the reviewed mathematical goals and
the existing output request. Each candidate explains incompatible medium, proof size, view or
artistic constraints. `planMathStudy` fixes the method, seed, controls and approved losses into a
digest. `renderMathStudy` reconstructs that plan and asks the host to authorize the matching
digest before it uses the built-in backend. The Python path executes a fixed repository entry
point with bounded data. It requires local Python 3 and times out within the requested budget,
with a 30-second ceiling. The TypeScript path checks cancellation before and after each bounded
study. Each exported recipe carries its editable controls and the digest of its mathematical
state. Display-only edits change the artifact and retain the state identity when the underlying
calculation is unchanged.

```bash
node bench/algorithms/src/math-gallery.ts /path/outside/git/new-math-gallery
node bench/algorithms/src/math-gallery.ts /path/outside/git/new-section four-space-section
pnpm test bench/algorithms bench/four-space bench/hopf-fibres bench/volume-art research/quantum-art labs/architectural-forms labs/concept-scenes bench/procedural-3d
```

The gallery uses a reviewed original concept, the existing creative-plan approval workflow and
13 bounded methods. It keeps each proof in its own editable source file. The section includes a
GLB, an SVG proof, source edge and face IDs, and a dimensional companion. The pavilion sample
connects an authorized normalized output from the existing synthetic mapping graph to screen
openness. Its floor and posts are unchanged by this input. Source admission is scoped to the
specific mapped sample. Missing, denied or unverified inputs stop planning, as does a data
binding that would override an explicit control.

The PNG variants can use a reviewed single-colour palette without changing the state. Fixed
multicolour proofs report unsupported palette constraints. The interference study is a
classical CPU simulation of a unitary walk alongside matched classical probabilities and
decorative brightness. Its position and iteration axes have distinct roles. The moving volume
keeps three spatial axes and a separate time axis. The architectural assets are original
fictional studies. The export path makes no structural or physical quantum claim.

The individual renderers and original study recipes remain usable. To roll back a local edit,
replay the earlier controls against their original approved brief and method. Revert this feature
commit to remove the planning adapter. Use a fresh output directory for each run. Physical GPU,
real-model operation and independent exact-head qualification require separate evidence.
