# Storyboard and timeline

Issue [#274](https://github.com/GeneratedArt/model/issues/274). Run `pnpm test packages/art-storyboard`.
A v1 storyboard binds an approved brief and records rational rate, half-open shots, scene subjects,
camera, pose, light, opacity, cues and timing origins. Camera and subject controls have separate
tracks. The controlled phrase parser accepts first, then, overlap, hold and return clauses over
approved action names. Unsupported clauses require review before building a schedule.
`compileStoryboard` resolves dependencies and refuses contradictory overlaps, time outside the
timeline and offscreen subjects protected by the brief.

For a six-second smooth loop at 24 fps, export frames 0 through 143. The endpoint at time
144/24 is a virtual join used for position and velocity checks. Intentional cuts can change pose
while retaining subject identity. The contact sheet marks the sampled times and supports reduced
motion inspection. Perspective and focus are timeline concepts with separate renderer capability.
`retime` reports the invalidated action spans and returns a digest-bound inverse.
