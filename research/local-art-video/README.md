# Local neural video research

Issue [#276](https://github.com/GeneratedArt/model/issues/276). Run `pnpm test research/local-art-video` or
`PYTHONPATH=research/image-synthesis/src:research/image-synthesis/test:research/local-art-video/src python3 -B research/local-art-video/test/video_cases.py`.

`video_request` accepts explicitly selected text-to-video or image-to-video. Both modes bind the
approved shot, brief, negative constraints, seed, components, sampling recipe, rational frame rate
and ceilings. An image-conditioned run requires cleared RGB8 input with an exact digest and
matching dimensions. For a known eight-frame fixture at 30000/1001 fps, the synthetic worker
replays eight RGB frame digests. A missing image condition returns `missing_image_condition`
before a reservation. The work ceiling is 256 MiB and the output has at most 144 frames.

The evaluator checks within-shot changes, identity and background continuity, camera direction,
timed landmarks, paired constraints, loop seam and recorded edit cost. It excludes declared cut
boundaries from the inside-shot change measure. Repeated still frames fail requested movement.
A camera measure can be absent, and independent preference remains open until reviewed.
Comparison retains each route's evidence class and preserves failures alongside successes.

Wan 2.1 is a documented candidate. Review the exact text and image model, component digests, task
licences, operating environment and memory separately. No candidate engine is registered by default.
Run the procedural arm through the verified video path, then admit the optional local model through
the shared research port. A qualitative recommendation needs independent observed results for both
arms. The injection can be removed or disabled without touching the procedural path.
[Wan 2.1 technical report](https://arxiv.org/abs/2503.20314)

`wan_worker` accepts a host-prepared Wan pipeline for one exact mode and pinned recipe. Image-to-video requires a verified RGB8 image and a local image decoder. The adapter forwards the seed, requested frame count and sampling settings and refuses a partial clip. The supervisor must enforce wall time and resources on an actual engine, including a stalled kernel. The evaluator measures within-shot motion and camera direction separately on each side of a cut.

The paired RGB fixture uses explicit rational timing and separate method labels. It does not encode a movie or qualify a neural model. See [the benchmark record](../../bench/inference/EVALUATION-EVIDENCE.md) for what was measured.
