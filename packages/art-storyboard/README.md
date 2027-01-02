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

Contact sheets show bounded view-space trails inside each shot, label frame and cue identifiers,
and retain timestamped captions. Reduced-motion inspection shows the opening pose of each
shot while preserving the original timestamp and cue. The video route validates the same
protected subject bounds after applying fixed-tick interactive controls.

`shotMotion` produces the compiled storyboard digest, exact frame count, intentional cuts and
half-open spans with requested spatial changes. It includes camera movement and excludes lighting
or opacity-only changes. A hold with a declared spatial change counts at its visible endpoint.
A cut never supplies the transition needed to prove motion in a shot. The plan can be reviewed and
attached to a local media admission receipt.
