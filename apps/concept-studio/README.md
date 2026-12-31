# Offline concept studio fixture

The #277 fixture carries three blue folded forms around an empty centre from a brief through an approved direction and versioned workflow. Its artifacts include editable Canvas source, a layered SVG, a lossless PNG, an editable GLB with a camera-turntable sidecar and a 72-frame YUV4MPEG2 loop. The original fixture uses 80×80 pixels, 12 fps and seed 14.

```bash
node apps/concept-studio/src/cli.ts --lifecycle
node apps/concept-studio/src/cli.ts --sensor
node scripts/test.mjs apps/concept-studio apps/art-dialogue packages/art-output-plans packages/visual-edit apps/creative-demo
```

`--lifecycle` prints a digest-bound record of the baseline, “only slow the unfolding” revision, undo and the separate #192 ArtworkManifest replay. The edit changes `outerSpeed`. The duration, subject IDs, centre, palette and camera survive the edit. The baseline and restored receipt digests match. The studio independently reopens the PNG and GLB, checks SVG layer identities and decodes all video frames against the CPU reference. A still substituted for video or an invalid mesh fails verification. The CLI's `--video` option emits Y4M bytes for inspection with another decoder.

`--sensor` uses Python 3 and the existing #234 mapping graph. It validates each synthetic sample's influence and renders the derived seed as an ink study. It reports a blocked mapping when the local runtime is unavailable.

An interactive host can use `draft` or `draftFromVoice`, review the brief and alternatives, and call `previewPlan` before confirming a workflow digest with `renderApproved`. A corrected transcript enters through the existing consent and transcript revision API. A spoken revision produces a proposal for review. A visual reference requires an authorized digest and a marked region. The feedback proposes a reversible edit. Source reconciliation returns a conflict for overlapping changes and preserves disjoint hand edits. The host can inspect staged losses, diff branches, undo, redo or forget the session. Current fixture execution accepts a bounded set of controls. Unsupported locks and stale previews are refused before dispatch.

Save only after confirming the **baseline** or **revised** receipt shown in the lifecycle record. Choose a private owner-only directory outside any Git checkout.

```bash
node apps/concept-studio/src/cli.ts --save "$PRIVATE_DIR" "$CONFIRMED_BASELINE_RECEIPT"
node apps/concept-studio/src/cli.ts --save-revision "$PRIVATE_DIR" "$CONFIRMED_REVISED_RECEIPT"
```

Each export creates a new directory with an evidence manifest and exact file digests. Raw transcripts and reference pixels stay out of the evidence. Remove the export directory to discard it and use `forget()` to clear the in-memory session. The fixture leaves artistic review pending.

For optional audiovisual execution, `studioWorkflow` accepts a separately approved original PCM WAV digest, rights digest and sample rate. Pass that exact workflow digest to `renderAudiovisual` with a rights check and a private directory. The Linux adapter uses local FFmpeg and ffprobe for FFV1/PCM Matroska. It compares all decoded frames, original sample bytes, channel count, sample padding and packet timing. A short track is padded with silence to the exact video duration. The default CLI emits silent output.

All inputs and artifacts here are synthetic. CPU raster replay, serialization and decoder checks are measured locally. Browser execution, interactive 3D rendering, actual speech recognition, GPU performance and neural model output require separate qualified evidence.
