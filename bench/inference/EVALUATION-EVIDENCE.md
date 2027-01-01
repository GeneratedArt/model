# Local multimodal model evaluation

Base main is `d1752f4124abb2bc5ff45c8caf8b64e5a03d3f2a`. The pull request records the tested feature commit, exact test totals and benchmark digest.

| Issue | Reproducible evidence                                                                                                                                                                                                                                                           | Remaining dependency                                                                                                              |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| #12   | Matched precision arms replay identical prompts, exclude missing cells and stop on unconfirmed teardown. Existing capacity and raw receipt formats are retained. The gateway workload adapter can consume independent creative code, repair, reasoning and vision observations. | Approved local model, runtime, hardware and holdout. Physical rendering headroom needs measurement.                               |
| #15   | Exact, allowlisted cost and measurement aggregation covers failures, cancellations and simultaneous work. Synthetic reviews cannot overwrite observed reviews. Missing rates or accepted results leave cost per accepted result unknown.                                        | Observed jobs, a dated cost rate and independent disposition. Shared physical device cost needs independently measured occupancy. |
| #206  | Offline paired trials cover deterministic templates, base, retrieval, tools and combined retrieval/tools. Additional prompt and prebuilt-adapter arms obey the same holdout and identity guards.                                                                                | Authorized owned data, verified partitions and observations for actual specialization comparisons.                                |
| #205  | Prepared local diffusion pipeline contract plus 512 and 1024 paired synthetic RGB fixtures. Includes exact shape, provenance, resource and rights checks.                                                                                                                       | Approved component files, enforced offline execution and independent image quality review.                                        |
| #276  | Separate prepared text-to-video and image-to-video pipelines, eight-frame paired RGB fixtures, corruption rejection and per-shot motion checks.                                                                                                                                 | Approved task-specific Wan files and hardware, independently decoded real video and quality review.                               |

## Reproduce

```bash
node bench/inference/src/cli.ts plan
node bench/inference/src/cli.ts recommend
python3 -B bench/inference/media_evaluation.py
python3 -B -m unittest discover -s research/specialization
node scripts/test.mjs bench/inference packages/telemetry research/image-synthesis research/local-art-video
pnpm check
```

The matched image baseline retains a procedural layer. The synthetic direct arm only supplies RGB. The video arms preserve exact frame count and timing in the fixture, and the assessor detects held frames and distinguishes cuts. A separately prepared engine is admitted only after the existing offline and resource ports authorize the request. The procedural test reports RGB frames, with encoded playback tracked separately.

The checkout can rank no actual model. No compatible local model executor, approved weights or accelerator access was available for these runs. The authorized Drive folder had no files attached to the workspace. Baseline #285 landed on a feature branch, so its independent video export integration was outside the pinned main. The benchmark uses its own original RGB reference and does not qualify that export path.

Rollback is to keep the default disabled model profiles and the existing procedural route. Independent code review and observed qualification are tracked separately.

## Procedural video round trip

An FFV1 round trip verified eight distinct original 64×64 RGB frames at 30000/1001 fps. The decoded bytes matched the original SHA-256 `c23cbbc2a091d4fc182c428483bf82e3ba845c48c90d8a7470032b06810e7b8b`. This is a local codec observation for the procedural fixture.

```bash
work=$(mktemp -d)
PYTHONPATH=bench/inference python3 -B -c 'import sys; from media_evaluation import LAYER, procedural; sys.stdout.buffer.write(b"".join(procedural(64, i, LAYER) for i in range(8)))' > "$work/input.rgb"
ffmpeg -v error -f rawvideo -pix_fmt rgb24 -s 64x64 -r 30000/1001 -i "$work/input.rgb" -c:v ffv1 "$work/procedural.mkv"
ffprobe -v error -count_frames -show_entries stream=codec_name,width,height,avg_frame_rate,nb_read_frames "$work/procedural.mkv"
ffmpeg -v error -i "$work/procedural.mkv" -f rawvideo -pix_fmt rgb24 "$work/decoded.rgb"
cmp "$work/input.rgb" "$work/decoded.rgb"
```
