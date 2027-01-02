"""Pixel measurements for original, color-marked comparison shots."""

from dataclasses import dataclass
from hashlib import sha256

from media_port import MotionPlan, Refused, Request, Result, digest, integer, ref, verified_frames, wire
from video_study import Sample, Shot, assess, compare


@dataclass(frozen=True)
class Target:
    colour: tuple[int, int, int]
    minimum_pixels: int
    expected_box: tuple[int, int, int, int]  # x and y ends are exclusive


@dataclass(frozen=True)
class Calibration:
    subject: Target
    landmark: Target
    landmark_world_x: float
    background_rows: int
    tolerance: int = 0


def inspect_pixels(pixels, width, height, calibration):
    rows = (calibration.subject, calibration.landmark)
    if (type(pixels) is not bytes or len(pixels) != width * height * 3
        or not integer(calibration.background_rows, 1, height)
        or not 0 <= calibration.landmark_world_x <= width
        or not integer(calibration.tolerance, 0, 24)):
        raise Refused("invalid_calibrated_capture")
    for target in rows:
        x, y, right, bottom = target.expected_box
        if (len(target.colour) != 3 or not all(integer(value, 0, 255) for value in target.colour)
            or not 0 <= x < right <= width or not 0 <= y < bottom <= height
            or not integer(target.minimum_pixels, 1, width * height)):
            raise Refused("invalid_calibrated_target")
    if all(abs(a-b) <= 2*calibration.tolerance for a,b in zip(rows[0].colour, rows[1].colour, strict=True)):
        raise Refused("ambiguous_calibrated_targets")

    counts = [0, 0]
    totals = [0.0, 0.0]
    outside = [0, 0]
    red = False
    for index in range(width * height):
        red_channel, green, blue = pixels[index*3:index*3+3]
        red |= red_channel > 128 and red_channel > 1.3 * max(green, blue)
        for i, target in enumerate(rows):
            r, g, b = target.colour
            if max(abs(r-red_channel), abs(g-green), abs(b-blue)) <= calibration.tolerance:
                x, y = index % width, index // width
                left, top, right, bottom = target.expected_box
                counts[i] += 1
                totals[i] += x + 0.5
                outside[i] += int(not (left <= x < right and top <= y < bottom))
    present, anchor = [count >= target.minimum_pixels for count, target in zip(counts, rows, strict=True)]
    centre_x = totals[0] / counts[0] if present else None
    # The stationary landmark moves opposite the camera in the orthographic reference.
    camera = calibration.landmark_world_x - totals[1] / counts[1] if anchor else 0
    failures = tuple(reason for reason, active in (
        ("red-present", red), ("subject-outside-region", outside[0]),
        ("landmark-outside-region", outside[1]), ("landmark-missing", not anchor),
    ) if active)
    background = pixels[-calibration.background_rows*width*3:]
    return Sample(pixels, ("subject",) if present else (), camera, anchor, background, failures), centre_x, counts[0]


def audit_clip(shot: Shot, motion: MotionPlan, frames: tuple[bytes, ...],
               calibration: Calibration, *, evidence: str, match: str) -> dict:
    if (len(frames) != shot.frames or len(frames) != motion.frames or shot.cuts != motion.cuts
        or not integer(shot.width, 16, 1024) or not integer(shot.height, 16, 1024)
        or not integer(shot.frames, 2, 144)
        or sum(map(len, frames)) > 64 * 1024 * 1024):
        raise Refused("mismatched_capture")
    samples, centre, area = zip(*(inspect_pixels(frame, shot.width, shot.height, calibration)
                                  for frame in frames), strict=True)
    result = assess(shot, samples, evidence=evidence, match_digest=match)
    frame_hashes = [digest(frame) for frame in frames]
    stream_hash = sha256()
    for frame in frames:
        stream_hash.update(frame)
    frozen = tuple(start for start, stop in motion.moving
                   if all(value == frame_hashes[start] for value in frame_hashes[start+1:stop]))
    calibrated_static, missing_tracks = [], []
    for start, stop in motion.moving:
        subject_track = centre[start:stop]
        marker_track = samples[start:stop]
        if None in subject_track or not all(sample.camera_measured for sample in marker_track):
            missing_tracks.append(start)
            continue
        camera = tuple(sample.camera_x for sample in marker_track)
        if max(subject_track) - min(subject_track) <= 0.25 and max(camera) - min(camera) <= 0.25:
            calibrated_static.append(start)
    result.update(
        frame_digest="sha256:" + stream_hash.hexdigest(),
        frame_count=len(frames),
        frozen_requested_intervals=frozen,
        calibrated_static_intervals=calibrated_static,
        missing_motion_tracks=missing_tracks,
        motion_requirement=motion.identity(),
        subject_centre_x=centre,
        subject_area_range=(min(area), max(area)),
        camera_x=tuple(sample.camera_x if sample.camera_measured else None for sample in samples),
    )
    return result


def compare_capture(request: Request, receipt: Result, pixels: bytes, *,
                    motion: MotionPlan, shot: Shot, calibration: Calibration,
                    reference: tuple[bytes, ...], reference_project: str,
                    reference_evidence: str, reference_decoder: str) -> dict:
    motion.validate(request)
    if (shot.width, shot.height, shot.frames) != (request.width, request.height, request.frames):
        raise Refused("mismatched_capture")
    if not ref(reference_project) or not ref(reference_decoder) or (
        receipt.lineage.motion != motion.identity() and receipt.evidence_class != "synthetic"
    ):
        raise Refused("mismatched_capture_provenance")
    candidate = verified_frames(request, receipt, pixels)
    match = digest(wire([request.brief, request.shot, request.fps, request.seed, motion.identity()]))
    args = {"shot": shot, "motion": motion, "calibration": calibration, "match": match}
    baseline = audit_clip(frames=reference, evidence=reference_evidence, **args)
    baseline.update(editable_project=reference_project, decoder=reference_decoder)
    reviewed = audit_clip(frames=candidate, evidence=receipt.evidence_class, **args)
    reviewed.update(editable_project=None, decoder=dict(request.recipe.components)["decoder"],
                    latency_ms=receipt.latency_ms, peak_bytes=receipt.peak_bytes,
                    replay_class=receipt.replay)
    return compare(baseline, reviewed)
