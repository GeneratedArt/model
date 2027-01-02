# Twelve creative coding studies

Issue #256. Each graph starts from an original primitive or recurrence, applies two or more composition operations, and exposes three bounded controls. The source declares units, neutral values, ranges and dependencies. A schematic trace, neutral reference, alternate algorithm where applicable, and a deliberate fault travel with each study.

```bash
node scripts/test.mjs labs/creative-coding
node labs/creative-coding/src/contact-sheet.ts > /tmp/creative-studies.png
node labs/creative-coding/src/lesson-cli.ts rain-currents
node labs/creative-coding/src/lesson-cli.ts rain-currents --source
```

The contact sheet uses actual decoded CPU rasters. Rows follow the list below. The first column is the neutral image. Each pair that follows changes just one control to its lower and upper bounds. The frame and pointer sample stay fixed.

1. Breathing tiles — correlated seeded noise over repetition.
2. Ink grammar — uneven branching productions.
3. Nested blooms — rotated recursive offsets.
4. Seeded islands — reproducible disc sampling.
5. Rain currents — particles integrated through a vector field.
6. Warped ridges — domain displacement over a lattice.
7. Packed lanterns — collision-rejecting disc placement.
8. Cellular garden — bounded synchronous transitions.
9. Strange harbour — a Clifford attractor trace.
10. Lagoon contours — a signed-distance union and cutout.
11. Paper echo — finite feedback with decaying opacity.
12. Gesture thread — a wave with explicit pointer input.

The tests exercise the independent packing and seed invariants, changed decoded pixels for every control, fixed-time replay and refusal of a broken control link. Use the neutral preset or the prior graph to roll back. Browser profiles and independent artistic review are separate evidence.

The lesson command prints the seed, operation trace, editable controls and affected nodes, measured invariant and deliberate fault. Add `--source` to see the editable Canvas files and node-to-line mapping. The rain study checks that its mark count equals tracers multiplied by integration steps. Its one-frame fault is valid graph data and fails the motion check. Other lessons exercise invalid domains, missing random streams, insufficient packing separation, empty rasters and lost pointer response. The neutral study is the rollback point.

Each lesson report includes the visible bounds of the maximum-value edit, the decoded frame digest
at the same clock and pointer sample, and the exact undo result. A null bounds result means the
chosen edit did not change that sampled frame. The control-variation tests also exercise the
other endpoint, and the contact sheet shows both.
