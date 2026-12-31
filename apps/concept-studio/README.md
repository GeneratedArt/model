# Offline concept studio fixture

Issue #277. Start from the typed three-blue-folds brief, choose a direction,
and plan a bounded 80×80, 12 fps artifact set. The studio reuses the brief
parser, conversation revision history, visual compiler, CPU reference and
procedural scene contract. It emits editable Canvas source, an SVG still,
turntable scene data and a silent 72-frame YUV4MPEG2 loop. The verifier
reopens the scene, compares the program's repeat raster, and decodes all
72 video frames. A still substituted for a video fails. The alternative
sensor-evaluation example uses an original, fixed synthetic wave.

Branch and apply “only slow the unfolding.” The centre, palette and camera
stay fixed over six seconds. Undo restores the original artifact bytes.
A manually edited motion region produces a conflict. The selection store
requires explicit digest confirmation and can forget it locally.

Run `pnpm test apps/concept-studio`. Undo the last conversation change, or
forget the choice and discard the private in-memory result to roll back.
The Canvas bundle has its own browser prerequisites. This demo verifies its
CPU reference and reopenable scene data. Browser, scene-rendering and speech
qualification require dedicated evidence.

Use `node apps/concept-studio/src/cli.ts` for the worked typed receipt or
`--sensor` for the synthetic source. With `--video`, stdout carries only the
video bytes. Redirect them to a private file and use an independent Y4M decoder
to inspect the result.
