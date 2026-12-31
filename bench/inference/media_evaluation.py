"""Repeat the original RGB procedural and synthetic tensor comparison offline."""

from contextlib import nullcontext
import json
from pathlib import Path
import sys
import tempfile
from time import monotonic

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [
    str(ROOT / "research/image-synthesis/src"),
    str(ROOT / "research/local-art-video/src"),
]
from image_study import compare_image, image_request
from media_port import Admission, MockTensor, digest, run, verified_frames, wire
from video_study import Sample, Shot, assess, compare, video_request

BACKGROUND = bytes((20, 30, 44))
INK = bytes((97, 190, 149))
BRIEF = b"Show exactly one jade rectangle on a slate background. Keep red absent."
SHOT = b"Move the rectangle right one pixel per frame, with a fixed background."
LAYER = {"left": 9, "height_start": 1, "height_end": 2, "height_divisor": 3, "width_divisor": 6}


def procedural(size: int, frame: int, layer: dict) -> bytes:
    left = layer["left"] + frame
    width = max(3, size // layer["width_divisor"])
    top = size * layer["height_start"] // layer["height_divisor"]
    bottom = size * layer["height_end"] // layer["height_divisor"]
    empty = BACKGROUND * size
    drawn = BACKGROUND * left + INK * width + BACKGROUND * (size - left - width)
    return empty * top + drawn * (bottom - top) + empty * (size - bottom)


def request_for(size: int, mode: str):
    count = 1 if mode == "direct-image" else 8
    control = None
    if mode == "image-to-video":
        source = procedural(size, 0, LAYER)
        control = {"artifact": digest(source), "rights": digest(b"synthetic condition"), "role": "image",
                   "width": size, "height": size, "format": "rgb8"}
    job = {
        "version": 1, "mode": mode, "brief": digest(BRIEF), "prompt": digest(BRIEF),
        "shot": digest(SHOT) if count > 1 else None,
        "width": size, "height": size, "frames": count, "fps": [30000, 1001] if count > 1 else [1, 1],
        "seed": 27, "negatives": ["no-red"], "rights": digest(b"original materials"),
        "control": control,
        "recipe": {
            "family": "mock-tensor-v1", "components": {key: digest(key.encode()) for key in
                ("model", "encoder", "tokenizer", "denoiser", "decoder")},
            "library": digest(b"fixture-python"), "steps": 4, "sampler": "euler-fixed",
            "guidance_milli": 2500, "precision": "fp32", "device": "fixture-cpu",
        },
        "limits": {"peak_bytes": size * size * 12, "working_bytes": size * size * count * 3,
                   "milliseconds": 15000},
    }
    parser = image_request if mode == "direct-image" else video_request
    return parser(wire(job))


def approve(request):
    return Admission(
        request.identity, dict(request.recipe.components)["model"], request.recipe.library,
        request.recipe.device, request.rights, request.mode, monotonic() + 30, True,
        digest(b"offline synthetic fixture"),
    )


def observed_sample(pixels: bytes, size: int) -> Sample:
    middle = size // 2 * size * 3
    starts = [x for x in range(size) if pixels[middle + x * 3: middle + x * 3 + 3] == INK]
    runs = sum(index == 0 or x != starts[index - 1] + 1 for index, x in enumerate(starts))
    centre = sum(starts) / len(starts) if starts else 0
    return (
        Sample(pixels, ("rectangle",) if runs == 1 else (), 0, False, pixels[:size * 3],
               ("red-present",) if any(pixels[i] > 170 for i in range(0, len(pixels), 3)) else ()),
        centre if starts else None,
    )


def evaluate(size: int, mode: str, root: Path) -> dict:
    request = request_for(size, mode)
    result = run(request, root=root, reserve=lambda _: nullcontext(),
                 read_control=lambda _: procedural(size, 0, LAYER), admit=approve,
                 worker=MockTensor(), now=monotonic, cancelled=lambda: False)
    pixels = (root / result.artifact).read_bytes()
    candidate = verified_frames(request, result, pixels)
    reference = tuple(procedural(size, index, LAYER) for index in range(request.frames))
    report = {
        "mode": mode, "request_digest": request.identity,
        "baseline_method": "editable-procedural-rgb",
        "baseline_digest": digest(b"".join(reference)),
        "baseline_layer_digest": digest(wire(LAYER)), "candidate_digest": result.digest,
        "candidate_evidence": result.evidence_class, "baseline_evidence": "synthetic",
        "measured_worker_wall_ms": result.latency_ms, "estimated_fixture_working_bytes": result.peak_bytes,
        "model_recommendation": None,
    }
    if mode == "direct-image":
        for key, frames, layers in (("baseline", reference, 1), ("candidate", candidate, 0)):
            sample, _ = observed_sample(frames[0], size)
            report[key] = compare_image(
                request=request, observed=frames[0], reference=reference[0],
                intended_counts={"rectangle": 1}, captured_counts={"rectangle": len(sample.subjects)},
                editable_layers=layers, background=tuple(BACKGROUND), evidence_class="synthetic",
            )
            report[key]["negative_constraint_failures"] = sample.constraints
    else:
        shot = Shot(size, size, request.frames, (), True, False, 0, (), ("rectangle",))
        captures = [tuple(observed_sample(frame, size) for frame in frames)
                    for frames in (reference, candidate)]
        match = digest(wire([request.brief, request.shot, request.seed, request.fps, size]))
        arms = [assess(shot, tuple(sample for sample, _ in observations), evidence="synthetic", match_digest=match)
                for observations in captures]
        report["comparison"] = compare(*arms)
        report["subject_centre_x"] = [[centre for _, centre in observations] for observations in captures]
        report["fps"] = list(request.fps)
    return report


def main():
    with tempfile.TemporaryDirectory(prefix="ga-media-bench-") as work:
        root = Path(work)
        rows = [evaluate(size, "direct-image", root) for size in (512, 1024)]
        rows += [evaluate(64, mode, root) for mode in ("text-to-video", "image-to-video")]
        print(json.dumps({"version": 1, "evidence_class": "synthetic", "rows": rows}, sort_keys=True))


if __name__ == "__main__":
    main()
