# Local video export

Issue [#275](https://github.com/GeneratedArt/model/issues/275). Run `pnpm test labs/art-video-export`.
For the opt-in original fixtures on Linux with FFmpeg and ffprobe at their standard paths, run
`GART_RUN_MEDIA=1 pnpm test labs/art-video-export`. The latter test selects the installed fixture
tools explicitly. Deployment and proposed-code execution profiles remain with #17 and #23.

Supply a trusted procedural `VideoSource`, an approved local tool profile with executable digests,
a local derivative rights receipt and a private destination. The source stream is bounded opaque
sRGB RGB8. The only output profile is lossless FFV1 in Matroska, with optional mono 48 kHz PCM.
A 48-frame 96 × 64 clip at 30000/1001 fps decodes to 48 RGB frames and a duration of about 1.602 s.
The independent file readback checks stream count, presentation times, dimensions, all RGB frame
digests and audio sample values. Matroska's timestamp tolerance is 0.51 ms. PCM has zero codec
delay. The manifest records when sRGB transfer is carried in project stream metadata.

The exporter reserves disk headroom, bounds the input and decode, and verifies a temporary file
before linking the derivative. The destination keeps the editable project, captions and manifest
beside the movie. Unapproved tools, duplicate output names, corrupt data and blank videos refuse
publication. A PNG sequence is returned through a separate incomplete export path. Reusing its
prefix requires the same source revision and frame digests. Roll back by retaining the source
and removing the local derivative folder.

## Reopenable project and evidence

Run `node labs/art-video-export/src/demo.ts <existing-local-directory>` to render the
original silent **Orbit Tide** study. The prompt goes through the repository's controlled
brief parser and approval. The resulting 320 × 180 programme uses a 144-frame, 24 fps
half-open loop with object orbits, a returning camera move and an empty central region.
Alongside the playable movie, the command writes the editable layout, storyboard contact sheet,
captions, still proof and versioned project.

`asVideoSource` accepts optional archived motion controls for unlocked subjects or the
orthographic camera. Recorded gestures and synthetic control values are sampled with the same
rational presentation clock as the encoder. Locked layers and protected viewport or clear-area
constraints remain enforced. Missing device state in the trace refuses the frame.
Procedural loops that have no declared join proof require review before encoding.

Before publication, `restoreVideoProject` reconstructs the renderer input from the saved
project and checks every frame digest against it. FFprobe verifies the stream rate, pixel
format, dimensions and timestamps independently. FFmpeg decodes every RGB frame for an
exact byte comparison. The receipt binds the renderer version, project file digest, timeline,
frame range, frame digest sequence, encoder arguments, executable identities and local
derivative rights. Mean byte differences separate within-shot movement, deliberate cuts and
the virtual loop's visible join. The last visible frame precedes the virtual time endpoint.

The demonstration is silent. The existing optional PCM fixtures contain a calibration pulse.
Keep the saved project for a reproducible re-export and restore the previous project revision
to roll back an edit. Procedural scene export and the disabled neural video experiments
remain separate routes.

The decode receipt also records the storyboard's requested motion spans. The exporter refuses an
entirely frozen spatial action before publishing. The original silent **Signal Crossing** demo
has a still opening, spatial and camera motion, and a deliberately declared cut. Its executable,
verified RGB capture and independent pixel study are described in the
[local research comparison](../../research/local-art-video/README.md#decoded-comparison-study).
