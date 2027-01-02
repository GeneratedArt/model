"""Reproduce the original decoded procedural and synthetic video comparison."""

import argparse
from contextlib import nullcontext
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic

from capture_study import Calibration, Target, audit_clip, compare_capture
from image_study import image_request
from media_port import Admission, MockTensor, MotionPlan, Refused, digest, run, verified_frames, wire
from video_study import Shot, video_request

SIZE = (96, 64)
COUNT = 48
FPS = (24, 1)
CALIBRATION = Calibration(
    subject=Target((97, 190, 149), 50, (13, 26, 59, 41)),
    landmark=Target((218, 178, 108), 50, (57, 11, 80, 21)),
    landmark_world_x=74,
    background_rows=8,
)


def read(path, limit):
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise Refused("capture_byte_limit")
    return data


def admit(request, motion):
    return Admission(
        request.identity, dict(request.recipe.components)["model"], request.recipe.library,
        request.recipe.device, request.rights, request.mode, monotonic() + 30, True,
        digest(b"synthetic-only fixture supervisor"), request.inputs, None if motion is None else motion.identity(),
    )


def fixture_spec(capture):
    return {
        "brief": capture["approvedBrief"], "negatives": ["no-red"],
        "width": SIZE[0], "height": SIZE[1], "seed": capture["seed"],
        "recipe": {
            "family": "mock-tensor-v1",
            "components": {key: digest(("fixture-" + key).encode()) for key in
                           ("model", "encoder", "tokenizer", "denoiser", "decoder")},
            "library": digest(b"stdlib fixture"), "sampler": "euler-fixed", "steps": 4,
            "guidance_milli": 2500, "precision": "fp32", "device": "fixture-cpu",
        },
        "limits": {"peak_bytes": 4*1024*1024, "working_bytes": 4*1024*1024, "milliseconds": 15000},
        "rights": digest(b"original generated signal crossing, local research only"),
    }


def masked_edit(folder, work, capture, source):
    mask = read(folder / "edit-mask.gray", SIZE[0]*SIZE[1])
    raw = dict(fixture_spec(capture), version=2, mode="direct-image", shot=None, frames=1, fps=(1, 1),
               seed=capture["seed"] + 19,
               source=capture["edit"]["source"], control=capture["edit"]["mask"], strength_milli=500,
               prompt=digest(b"Repaint the jade disk without moving the amber marker. Use no red."))
    request = image_request(wire(raw))
    receipt = run(request, root=work, reserve=lambda _: nullcontext(),
                  read_control=lambda item: source if item.role == "image" else mask,
                  admit=lambda job: admit(job, None), worker=MockTensor(), now=monotonic,
                  cancelled=lambda: False)
    edited, = verified_frames(request, receipt, read(work / receipt.artifact, request.output_bytes))
    inside = outside = 0
    for i, mask_value in enumerate(mask):
        if source[i*3:i*3+3] != edited[i*3:i*3+3]:
            if mask_value == 255:
                inside += 1
            else:
                outside += 1
    if inside < 1 or outside:
        raise Refused("masked_edit_not_local")
    return {
        "evidence_class": receipt.evidence_class, "request": request.identity,
        "source": digest(source), "mask": digest(mask), "candidate": receipt.digest,
        "changed_pixels_inside": inside, "changed_pixels_outside": outside,
        "editable_project": capture["project"],
    }


def original_capture(folder):
    capture = json.loads(read(folder / "capture.json", 32768))
    manifest = json.loads(read(folder / "manifest.json", 65536))
    project = read(folder / "project.json", 65536)
    movie = read(folder / "video.mkv", 4 * 1024 * 1024)
    width, height = SIZE
    step = width * height * 3
    pixels = read(folder / "capture.rgb", COUNT * step)
    frames = tuple(pixels[i:i+step] for i in range(0, len(pixels), step))
    frame_receipt = digest(b"generatedart:art-video/v1/rgb-frame-digests\n"
                           + wire([digest(frame) for frame in frames]).rstrip(b"\n"))
    if (
        capture["method"] != "editable-procedural" or capture["artwork"] != "synthetic"
        or (capture["width"], capture["height"]) != SIZE or tuple(capture["fps"]) != FPS
        or len(pixels) != COUNT * step or capture["raw"] != digest(pixels)
        or manifest["decoded"]["frames"] != COUNT or manifest["decoded"]["pixels"] != "exact-rgb24"
        or capture["decoderReceipt"] != manifest["digest"] or manifest["provenance"]["frames"] != frame_receipt
        or capture["project"] != digest(project) or capture["project"] != manifest["provenance"]["project"]
        or capture["movie"] != digest(movie) or capture["movie"] != manifest["output"]
        or capture["approvedBrief"] != manifest["approvedBrief"]
        or capture["decoder"] != manifest["toolchain"]["pins"]["encoder"]["digest"]
        or capture["motion"] != manifest["temporal"]["requestedMotion"]
    ):
        raise Refused("capture_provenance_mismatch")
    return capture, frames


def evaluate(folder):
    capture, reference = original_capture(folder)
    shot = Shot(*SIZE, COUNT, (24,), True, False, 1, ((0, 0), (23, 10), (24, 0), (47, 7)),
                ("subject",))
    rows = []
    with TemporaryDirectory(prefix="signal-crossing-fixtures-") as directory:
        root = Path(directory)
        edit = masked_edit(folder, root, capture, reference[0])
        for mode in ("text-to-video", "image-to-video"):
            source = reference[0]
            raw = dict(fixture_spec(capture), version=1, mode=mode, prompt=digest(capture["brief"].encode()),
                       shot=capture["motion"]["shot"], frames=COUNT, fps=FPS,
                       control=capture["edit"]["source"] if mode == "image-to-video" else None)
            request = video_request(wire(raw))
            motion = MotionPlan.from_storyboard(capture["motion"], request)
            worker = MockTensor()
            started = monotonic()
            try:
                receipt = run(request, root=root, reserve=lambda _: nullcontext(), read_control=lambda _: source,
                              admit=lambda job: admit(job, motion), worker=worker, motion=motion,
                              now=monotonic, cancelled=lambda: False)
            except Refused as error:
                if str(error) != "frozen_requested_motion":
                    raise
                match = digest(wire([request.brief, request.shot, request.fps, request.seed, motion.identity()]))
                baseline = audit_clip(shot, motion, reference, CALIBRATION, evidence="observed", match=match)
                baseline.update(editable_project=capture["project"], decoder=capture["decoder"])
                comparison = {
                    "procedural": baseline, "candidate": {
                        "evidence_class": "synthetic", "outcome": "refused", "reason": str(error),
                        "artifact": None, "latency_ms": round((monotonic() - started) * 1000),
                        "peak_bytes": worker.peak_bytes,
                    },
                    "comparable_observations": False, "recommendation": "real_candidate_blocked",
                }
            else:
                comparison = compare_capture(
                    request, receipt, read(root / receipt.artifact, request.output_bytes),
                    motion=motion, shot=shot, calibration=CALIBRATION, reference=reference,
                    reference_project=capture["project"], reference_evidence="observed",
                    reference_decoder=capture["decoder"],
                )
            comparison["procedural"]["latency_ms"] = capture["elapsedMs"]
            comparison["procedural"]["supervisor_peak_rss_kib"] = capture["maxSupervisorRssKiB"]
            rows.append({"mode": mode, "request": request.identity, **comparison})
    return {"version": 1, "fixture": "signal-crossing", "rows": rows, "masked_image": edit,
            "neural_qualification": "blocked", "independent_preference": None}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(evaluate(args.folder), sort_keys=True, allow_nan=False, indent=2))
    except (OSError, KeyError, TypeError, ValueError):
        parser.exit(2, "signal_crossing_capture_refused\n")


if __name__ == "__main__":
    main()
