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

`wan_worker` accepts a host-prepared Wan pipeline for one exact mode and pinned recipe.
Image-to-video requires a verified RGB8 image, exact conditioning rights and a local image decoder.
The adapter forwards the seed, requested frame count and sampling settings and refuses a partial
clip. The supervisor must enforce wall time and resources on an actual engine, including a stalled
kernel. The reviewer supplies the storyboard motion plan and its approval digest on the admission
receipt. A requested movement span must contain at least two visible frames in one shot. An
intentional cut cannot satisfy a motion requirement and a whole frozen span refuses publication.
Static holds outside those spans are allowed. The same guard runs for editable local video export.

## Decoded comparison study

```bash
mkdir /path/outside/git/signal-study
node labs/art-video-export/src/research-demo.ts /path/outside/git/signal-study
PYTHONPATH=research/image-synthesis/src python3 -B \
  research/local-art-video/src/signal_crossing.py /path/outside/git/signal-study/signal-crossing
```

The original **Signal Crossing** fixture renders 48 frames at 24 fps. Its two shots start at
frames 0 and 24. A jade disc moves independently of the camera and a fixed amber landmark lets the
pixel audit measure each pan. The audit verifies the editable project digest and decoded-frame
receipt before comparing measurements. It uses swatch bounds, reserved background rows and
independently measured landmark positions. These image measurements apply to the calibrated fixture.
General visual identity, artistic intent and preference still need independent review.

The CLI compares the real decoded procedural capture with an explicitly synthetic text-to-video
fixture and an image-to-video fixture. The second fixture freezes after the intended cut and the
report retains the refusal without publishing its frames. Use `compare_capture` for an
independently authorized engine capture with the same shot, dimensions, seed and rate. True neural
results need reviewed weights, compatible runtime and hardware, and an external reservation and
supervision receipt. Keep the saved project to roll back edits without depending on a generated
movie.

The same capture includes a Gray8 edit mask from its editable layout. The synthetic direct-image
replay verifies its approved source against the decoded opening frame and counts changed pixels
inside and outside the permitted area. The amber landmark and everything outside the selected
disc stay byte-identical.

The paired RGB fixture uses explicit rational timing and separate method labels. It does not encode a movie or qualify a neural model. See [the benchmark record](../../bench/inference/EVALUATION-EVIDENCE.md) for what was measured.
