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
