"""Matched short-shot evaluation using explicit capture observations."""

from dataclasses import asdict, dataclass
import math

from media_port import Request, Refused, digest, parse, ref, wire


def video_request(data: bytes) -> Request:
    return parse(data, mode_set={"text-to-video","image-to-video"})


CANDIDATE = {
    "family": "wan-video-v1",
    "enabled": False,
    "reference": "https://arxiv.org/abs/2503.20314",
    "upstream": "https://github.com/Wan-Video/Wan2.1",
    "request_modes": ("text-to-video","image-to-video"),
    "qualification": "assign separate exact task, component, licence and memory proof per mode",
}


@dataclass(frozen=True)
class Shot:
    width: int
    height: int
    frames: int
    cuts: tuple[int, ...]
    moving: bool
    loop: bool
    camera_direction: int
    landmarks: tuple[tuple[int,float], ...]
    required_subjects: tuple[str, ...]


@dataclass(frozen=True)
class Sample:
    pixels: bytes
    subjects: tuple[str, ...]
    camera_x: float
    camera_measured: bool
    background: bytes
    constraints: tuple[str, ...]


def distance(a: bytes,b: bytes) -> float:
    return sum(abs(x-y) for x,y in zip(a,b,strict=True))/(255*len(a))


def assess(shot: Shot, samples: tuple[Sample,...], *, evidence: str, edit_minutes: float | None = None,
           peak_bytes: int | None = None, match_digest: str | None = None) -> dict:
    if evidence not in ("synthetic","observed") or not 2 <= shot.frames <= 144 or len(samples)!=shot.frames or not 1 <= shot.width*shot.height <= 1024*1024:
        raise Refused("invalid_shot_evidence")
    if match_digest is not None and not ref(match_digest):
        raise Refused("invalid_match_digest")
    if tuple(sorted(set(shot.cuts))) != shot.cuts or any(not 1<=at<shot.frames for at in shot.cuts) or shot.camera_direction not in (-1,0,1):
        raise Refused("invalid_shot_boundaries")
    for s in samples:
        if len(s.pixels)!=3*shot.width*shot.height or not s.background or len(s.background)!=len(samples[0].background) or not math.isfinite(s.camera_x):
            raise Refused("corrupt_observation")
    if edit_minutes is not None and (not math.isfinite(edit_minutes) or edit_minutes<0) or peak_bytes is not None and (type(peak_bytes) is not int or peak_bytes<0):
        raise Refused("invalid_cost_observation")
    segments = tuple(zip((0, *shot.cuts), (*shot.cuts, shot.frames)))
    moving_segments = [(start, stop) for start, stop in segments if stop - start > 1]
    motion = [max(distance(samples[i-1].pixels,samples[i].pixels) for i in range(start+1,stop))
              for start, stop in moving_segments]
    frozen_segments = tuple(start for (start, _), delta in zip(moving_segments, motion, strict=True)
                            if shot.moving and delta <= 1e-8)
    background=[distance(samples[i-1].background,samples[i].background) for i in range(1,len(samples)) if i not in shot.cuts]
    identities=sum(len(set(shot.required_subjects)-set(sample.subjects)) for sample in samples)
    if any(type(at) is not int or not 0<=at<shot.frames or not math.isfinite(pos) for at,pos in shot.landmarks):
        raise Refused("invalid_landmark")
    observed_clock = all(s.camera_measured for s in samples)
    signed = [(samples[stop-1].camera_x-samples[start].camera_x)*shot.camera_direction
              for start, stop in moving_segments]
    order_error = max((abs(samples[frame].camera_x-wanted) for frame,wanted in shot.landmarks),default=None) if observed_clock else None
    return {
        "evidence_class": evidence,
        "shot_profile": digest(wire(asdict(shot))),
        "match_digest": match_digest,
        "distinct_frames": len({sample.pixels for sample in samples}),
        "frozen_motion": shot.moving and (not motion or bool(frozen_segments)),
        "frozen_segments": frozen_segments,
        "largest_inside_shot_delta": max(motion,default=None),
        "background_drift": max(background,default=None),
        "lost_subject_observations": identities,
        "wrong_camera_direction": any(value<=0 for value in signed) if shot.camera_direction and observed_clock and signed else None,
        "camera_landmark_error": order_error,
        "loop_seam": distance(samples[-1].pixels,samples[0].pixels) if shot.loop else None,
        "constraint_failures": tuple(sorted({constraint for s in samples for constraint in s.constraints})),
        "edit_minutes": edit_minutes,
        "peak_bytes": peak_bytes,
        "independent_preference": None,
    }


def compare(procedural: dict, neural: dict) -> dict:
    both_observed = procedural["evidence_class"] == neural["evidence_class"] == "observed"
    matched = (ref(procedural.get("match_digest")) and procedural.get("match_digest") == neural.get("match_digest")
               and ref(procedural.get("shot_profile")) and procedural.get("shot_profile") == neural.get("shot_profile"))
    return {"procedural":procedural,"candidate":neural,"comparable_observations":both_observed and matched,
        "recommendation":"independent_review_required" if both_observed and matched else "real_candidate_blocked"}


def wan_worker(engine, mode: str):
    """Bind the host's prepared pipeline to one of the two independently reviewed modes."""
    from prepared_pipeline import PipelineWorker

    if mode not in ("text-to-video", "image-to-video"):
        raise Refused("method_not_selected")
    return PipelineWorker(engine, "wan-video-v1", mode)
