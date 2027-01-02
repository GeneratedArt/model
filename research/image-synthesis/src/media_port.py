"""A bounded research transport above the existing native worker and device admission."""

from collections.abc import Callable, Iterable, Iterator
from contextlib import AbstractContextManager
from dataclasses import dataclass
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import re
import stat
import tempfile
from typing import Protocol


class Refused(ValueError):
    """Stable reason codes without artist text or host paths."""


def digest(data: bytes) -> str:
    return "sha256:" + sha256(data).hexdigest()


def wire(value: object) -> bytes:
    return (json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


def ref(value: object) -> bool:
    return type(value) is str and re.fullmatch(r"sha256:[a-f0-9]{64}", value) is not None


def token(value: object) -> bool:
    return type(value) is str and re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", value) is not None


def integer(value: object, low: int, high: int) -> bool:
    return type(value) is int and low <= value <= high


def shape(value: object, keys: str) -> bool:
    return type(value) is dict and value.keys() == set(keys.split())


@dataclass(frozen=True)
class Recipe:
    family: str
    components: tuple[tuple[str, str], ...]
    library: str
    sampler: str
    steps: int
    guidance_milli: int
    precision: str
    device: str


@dataclass(frozen=True)
class Control:
    role: str
    artifact: str
    rights: str
    width: int
    height: int
    format: str


@dataclass(frozen=True)
class Limits:
    peak_bytes: int
    working_bytes: int
    milliseconds: int


@dataclass(frozen=True)
class Request:
    mode: str
    brief: str
    prompt: str
    negatives: tuple[str, ...]
    shot: str | None
    width: int
    height: int
    frames: int
    fps: tuple[int, int]
    seed: int
    control: Control | None
    recipe: Recipe
    limits: Limits
    rights: str
    canonical: bytes
    source: Control | None = None
    strength_milli: int | None = None
    version: int = 1

    @property
    def output_bytes(self) -> int:
        return self.width * self.height * self.frames * 3

    @property
    def identity(self) -> str:
        return digest(self.canonical)

    @property
    def inputs(self) -> tuple[tuple[str, str, str], ...]:
        return tuple((item.role, item.artifact, item.rights)
                     for item in (self.source, self.control) if item is not None)


@dataclass(frozen=True)
class Conditioning:
    source: bytes | None
    guide: bytes | None


@dataclass(frozen=True)
class MotionPlan:
    shot: str
    frames: int
    cuts: tuple[int, ...]
    moving: tuple[tuple[int, int], ...]

    @classmethod
    def from_storyboard(cls, value, request: Request):
        if (not shape(value, "version shot frames cuts moving") or not integer(value["version"], 1, 1)
            or type(value["cuts"]) is not list or type(value["moving"]) is not list
            or any(type(span) is not list for span in value["moving"])):
            raise Refused("motion_plan_mismatch")
        plan = cls(value["shot"], value["frames"], tuple(value["cuts"]),
                   tuple(tuple(span) for span in value["moving"]))
        plan.validate(request)
        return plan

    def identity(self) -> str:
        return digest(wire({"version": 1, "shot": self.shot, "frames": self.frames,
                            "cuts": self.cuts, "moving": self.moving}))

    def validate(self, request: Request) -> None:
        if (request.mode == "direct-image" or self.shot != request.shot
            or not integer(self.frames, request.frames, request.frames) or type(self.cuts) is not tuple
            or type(self.moving) is not tuple or len(self.cuts) >= request.frames
            or len(self.moving) > request.frames
            or any(not integer(cut, 1, request.frames - 1) for cut in self.cuts)
            or tuple(sorted(set(self.cuts))) != self.cuts):
            raise Refused("motion_plan_mismatch")
        previous = 0
        for span in self.moving:
            if (type(span) is not tuple or len(span) != 2
                or not integer(span[0], previous, request.frames - 2)
                or not integer(span[1], span[0] + 2, request.frames)
                or any(span[0] < cut < span[1] for cut in self.cuts)):
                raise Refused("motion_plan_mismatch")
            previous = span[1]

    def check_frames(self, hashes: list[str]) -> None:
        for start, stop in self.moving:
            if all(hashes[i] == hashes[start] for i in range(start + 1, stop)):
                raise Refused("frozen_requested_motion")


MODES = {"direct-image", "text-to-video", "image-to-video"}
FAMILIES = {
    "direct-image": {"mock-tensor-v1", "local-diffusion-v1"},
    "text-to-video": {"mock-tensor-v1", "wan-video-v1"},
    "image-to-video": {"mock-tensor-v1", "wan-video-v1"},
}


def parse_control(value, roles, format_, width, height):
    if not shape(value, "role artifact rights width height format") or not ref(value["artifact"]) or not ref(value["rights"]):
        raise Refused("control_rights_or_reference")
    if (not token(value["role"]) or value["role"] not in roles or value["format"] != format_
        or not integer(value["width"], width, width) or not integer(value["height"], height, height)):
        raise Refused("control_shape_or_format")
    return Control(**value)


def parse(data: bytes, *, mode_set: set[str]) -> Request:
    if type(data) is not bytes or len(data) > 8192:
        raise Refused("request_size")
    try:
        job = json.loads(data)
        if wire(job) != data:
            raise Refused("noncanonical_request")
    except (ValueError, RecursionError, UnicodeError) as error:
        raise Refused("invalid_request_wire") from error
    fields = "version mode brief prompt negatives shot width height frames fps seed control recipe limits rights"
    v2 = type(job) is dict and integer(job.get("version"), 2, 2)
    if not shape(job, fields + (" source strength_milli" if v2 else "")):
        raise Refused("unknown_request_setting")
    mode = job["mode"]
    if (not token(mode) or mode not in MODES.intersection(mode_set)
        or not integer(job["version"], 1, 2) or (v2 and mode != "direct-image")):
        raise Refused("method_not_selected")
    if not all(ref(job[key]) for key in ("brief","prompt","rights")):
        raise Refused("unresolved_reference_or_rights")
    negatives = job["negatives"]
    if type(negatives) is not list or len(negatives) > 16 or not all(token(item) for item in negatives) or len(set(negatives)) != len(negatives):
        raise Refused("invalid_negative_constraints")
    w, h, frames, fps, seed = (job[key] for key in ("width","height","frames","fps","seed"))
    if not integer(w, 16, 1024) or not integer(h, 16, 1024) or not integer(seed, 0, 0xffffffff):
        raise Refused("invalid_dimensions_or_seed")
    if mode == "direct-image":
        if not integer(frames, 1, 1) or type(fps) is not list or len(fps) != 2 or not integer(fps[0], 1, 1) or not integer(fps[1], 1, 1) or job["shot"] is not None:
            raise Refused("unexpected_animation_controls")
    elif not ref(job["shot"]) or not integer(frames, 2, 144) or type(fps) is not list or len(fps) != 2 or not integer(fps[0], 1, 120000) or not integer(fps[1], 1, 2000) or math.gcd(*fps) != 1 or not 1 <= fps[0] / fps[1] <= 60:
        raise Refused("invalid_video_timing")
    control = job["control"]
    if control is not None:
        roles = {"mask", "edge", "depth"} if mode == "direct-image" else {"image"} if mode == "image-to-video" else set()
        control = parse_control(control, roles, "rgb8" if mode == "image-to-video" else "gray8", w, h)
    if mode == "image-to-video" and control is None:
        raise Refused("missing_image_condition")
    source, strength = None, None
    if v2:
        strength = job["strength_milli"]
        if job["source"] is not None:
            source = parse_control(job["source"], {"image"}, "rgb8", w, h)
        if source is not None:
            if not integer(strength, 1, 1000) or (control is not None and control.role != "mask"):
                raise Refused("invalid_image_conditioning")
        elif strength is not None or control is None or control.role == "mask":
            raise Refused("invalid_image_conditioning")
    recipe = job["recipe"]
    if not shape(recipe,"family components library sampler steps guidance_milli precision device") or not token(recipe["family"]) or recipe["family"] not in FAMILIES[mode]:
        raise Refused("unknown_recipe")
    expected = "model encoder denoiser decoder tokenizer"
    if v2 and control is not None and control.role in {"edge", "depth"}:
        expected += " conditioner"
    components = recipe["components"]
    if not shape(components, expected) or not all(ref(value) for value in components.values()) or not ref(recipe["library"]) or not token(recipe["device"]):
        raise Refused("unpinned_recipe")
    if recipe["sampler"] not in ("euler-fixed","flow-euler") or recipe["precision"] not in ("fp32","fp16","bf16") or not integer(recipe["steps"],1,80) or not integer(recipe["guidance_milli"],0,20000):
        raise Refused("invalid_sampler")
    if recipe["family"] == "mock-tensor-v1" and (recipe["device"] != "fixture-cpu" or recipe["precision"] != "fp32"):
        raise Refused("invalid_mock_profile")
    limits = job["limits"]
    minimum_work = w*h*frames*3
    if v2:
        minimum_work += w*h*((3 if source else 0) + (1 if control else 0))
    if not shape(limits, "peak_bytes working_bytes milliseconds") or not integer(limits["peak_bytes"],1,64*2**30) or not integer(limits["working_bytes"],minimum_work,256*2**20) or not integer(limits["milliseconds"],1,300000):
        raise Refused("invalid_media_budget")
    if strength is not None and strength * recipe["steps"] < 1000:
        raise Refused("insufficient_edit_steps")
    return Request(mode,job["brief"],job["prompt"],tuple(negatives),job["shot"],w,h,frames,tuple(fps),seed,control,
        Recipe(**{**recipe, "components":tuple(sorted(components.items()))}), Limits(**limits), job["rights"],data,source,strength,job["version"])


@dataclass(frozen=True)
class Admission:
    request: str
    model: str
    library: str
    device: str
    rights: str
    method: str
    expires_at: float
    locality_enforced: bool
    supervisor: str
    inputs: tuple[tuple[str, str, str], ...] = ()
    motion: str | None = None


class Worker(Protocol):
    evidence_class: str
    peak_bytes: int | None

    def frames(self, request: Request, control: bytes | Conditioning | None,
               check: Callable[[], None]) -> Iterator[bytes]: ...


@dataclass(frozen=True)
class Lineage:
    brief: str
    prompt: str
    shot: str | None
    seed: int
    fps: tuple[int, int]
    rights: str
    inputs: tuple[tuple[str, str, str], ...]
    supervisor: str
    motion: str | None


@dataclass(frozen=True)
class Result:
    request: str
    artifact: str
    digest: str
    frames: tuple[str, ...]
    replay: str
    evidence_class: str
    residual_nondeterminism: tuple[str, ...]
    peak_bytes: int | None
    latency_ms: int
    provenance: Recipe
    lineage: Lineage


def verified_frames(request: Request, result: Result, pixels: bytes) -> tuple[bytes, ...]:
    """Verify captured bytes before computing image or temporal scores."""
    mock = request.recipe.family == "mock-tensor-v1"
    if (
        result.request != request.identity or result.provenance != request.recipe
        or result.evidence_class != ("synthetic" if mock else "observed")
        or len(pixels) != request.output_bytes or digest(pixels) != result.digest
        or result.lineage != Lineage(request.brief, request.prompt, request.shot, request.seed,
                                    request.fps, request.rights, request.inputs,
                                    result.lineage.supervisor, result.lineage.motion)
        or not ref(result.lineage.supervisor)
        or (result.lineage.motion is not None and not ref(result.lineage.motion))
    ):
        raise Refused("artifact_evidence_mismatch")
    stride = request.width * request.height * 3
    frames = tuple(pixels[start:start+stride] for start in range(0, len(pixels), stride))
    if tuple(digest(frame) for frame in frames) != result.frames:
        raise Refused("artifact_evidence_mismatch")
    return frames


def protect_mask(pixels: bytes, source: bytes, mask: bytes) -> bytes:
    output = bytearray(pixels)
    for i, byte in enumerate(mask):
        if byte == 0:
            at = i * 3
            output[at:at+3] = source[at:at+3]
    return bytes(output)


class MockTensor:
    evidence_class = "synthetic"

    def __init__(self) -> None:
        self.peak_bytes: int | None = None

    def frames(self, request: Request, control: bytes | Conditioning | None,
               check: Callable[[], None]) -> Iterator[bytes]:
        width, height = request.width, request.height
        base = bytes((20,30,44)) * width
        source = control.source if isinstance(control, Conditioning) else None
        guide = control.guide if isinstance(control, Conditioning) else control
        self.peak_bytes = width * height * 6 + len(source or b"") + len(guide or b"")
        if self.peak_bytes > request.limits.peak_bytes:
            raise Refused("out_of_memory")
        ink = bytes((70 + request.seed % 61, 190, 149))
        size = max(3,width//6)
        for frame in range(request.frames):
            output=bytearray()
            left=(request.seed%(width//3)+frame)%(width-size)
            for row in range(height):
                check()
                band=bytearray(base)
                if height//3 <= row < 2*height//3:
                    for col in range(left,left+size):
                        at=row*width+col
                        rgb=ink
                        if guide is not None:
                            rgb=guide[at*3:at*3+3] if request.mode == "image-to-video" else ink if guide[at]>127 else base[col*3:col*3+3]
                        elif source is not None:
                            rgb=source[at*3:at*3+3]
                        band[col*3:col*3+3]=rgb
                output.extend(band)
            yield bytes(output)


Reserve = Callable[[Request], AbstractContextManager[None]]
ReadControl = Callable[[Control], bytes]
AdmissionPort = Callable[[Request], Admission | None]


def run(
    request: Request,
    *,
    root: Path,
    reserve: Reserve,
    read_control: ReadControl,
    admit: AdmissionPort,
    worker: Worker,
    real_enabled: bool = False,
    motion: MotionPlan | None = None,
    now: Callable[[],float],
    cancelled: Callable[[],bool],
) -> Result:
    request=parse(request.canonical,mode_set={request.mode})
    start=now()
    def check() -> None:
        if cancelled():
            raise Refused("cancelled")
        if now()-start >= request.limits.milliseconds/1000:
            raise Refused("deadline")
    check()
    mock=request.recipe.family=="mock-tensor-v1"
    if (mock and worker.evidence_class!="synthetic") or (not mock and (not real_enabled or worker.evidence_class!="observed")):
        raise Refused("local_adapter_disabled")
    if not mock and request.mode != "direct-image" and motion is None:
        raise Refused("approved_motion_plan_required")
    if motion is not None:
        motion.validate(request)
    motion_identity = None if motion is None else motion.identity()
    explicit_inputs = not mock or request.version == 2
    model=dict(request.recipe.components)["model"]
    def authorize() -> Admission:
        proof=admit(request)
        if (proof is None or proof.request!=request.identity or proof.model!=model or proof.library!=request.recipe.library or
            proof.device!=request.recipe.device or proof.rights!=request.rights or proof.method!=request.mode or
            not math.isfinite(proof.expires_at) or proof.expires_at<=now() or proof.locality_enforced is not True or not ref(proof.supervisor)
            or (explicit_inputs and proof.inputs != request.inputs) or proof.motion != motion_identity):
            raise Refused("admission_unverified")
        return proof

    def read(item: Control | None) -> bytes | None:
        if item is None:
            return None
        data = read_control(item)
        length = item.width * item.height * (3 if item.format == "rgb8" else 1)
        if type(data) is not bytes or len(data) != length or digest(data) != item.artifact:
            raise Refused("control_bytes_mismatch")
        return data

    authorize()
    validate_worker = getattr(worker, "validate", None)
    if validate_worker is not None:
        validate_worker(request)
    temp=None
    frame_hashes: list[str]=[]
    checksum=sha256()
    try:
        with reserve(request):
            check()
            proof=authorize()
            disk = os.statvfs(root)
            if disk.f_bavail * disk.f_frsize < request.output_bytes:
                raise Refused("media_storage_capacity")
            guide = read(request.control)
            source = read(request.source)
            mask = guide if source is not None else None
            if mask is not None and not set(mask) <= {0, 255}:
                raise Refused("nonbinary_edit_mask")
            if mask is not None and 255 not in mask:
                raise Refused("empty_edit_mask")
            conditioning = Conditioning(source, guide) if request.source is not None else guide
            with tempfile.NamedTemporaryFile(dir=root,prefix=".media-work-",delete=False) as handle:
                temp=Path(handle.name)
                worker_frames: Iterable[bytes] = worker.frames(request,conditioning,check)
                for frame in worker_frames:
                    check()
                    if type(frame) is not bytes or len(frame)!=request.width*request.height*3 or len(frame_hashes)>=request.frames:
                        raise Refused("invalid_engine_frame")
                    if worker.peak_bytes is not None and not integer(worker.peak_bytes,0,request.limits.peak_bytes):
                        raise Refused("out_of_memory")
                    if mask is not None and source is not None:
                        frame = protect_mask(frame, source, mask)
                    frame_hashes.append(digest(frame))
                    checksum.update(frame)
                    handle.write(frame)
                if len(frame_hashes)!=request.frames:
                    raise Refused("truncated_engine_output")
                if motion is not None:
                    motion.check_frames(frame_hashes)
                handle.flush()
            check()
            if not mock and worker.peak_bytes is None:
                raise Refused("resource_observation_missing")
            if proof.expires_at<=now():
                raise Refused("admission_unverified")
        check()
        if authorize().supervisor != proof.supervisor:
            raise Refused("admission_unverified")
        output="sha256:"+checksum.hexdigest()
        final=root/(checksum.hexdigest()+".rgb")
        try:
            os.link(temp,final)
        except FileExistsError:
            flags=os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK
            with os.fdopen(os.open(final,flags),"rb") as old, temp.open("rb") as fresh:
                if not stat.S_ISREG(os.fstat(old.fileno()).st_mode):
                    raise Refused("artifact_collision")
                for chunk in iter(lambda: fresh.read(65536),b""):
                    if old.read(len(chunk))!=chunk:
                        raise Refused("artifact_collision")
                if old.read(1):
                    raise Refused("artifact_collision")
        return Result(request.identity,final.name,output,tuple(frame_hashes),
            "exact-fixture" if mock else "environment-sensitive",worker.evidence_class,
            () if mock else ("kernel-order","device-driver","precision"),worker.peak_bytes,int((now()-start)*1000),
            request.recipe, Lineage(request.brief, request.prompt, request.shot, request.seed,
                                    request.fps, request.rights, request.inputs, proof.supervisor, motion_identity))
    except MemoryError:
        raise Refused("out_of_memory") from None
    except OSError:
        raise Refused("local_storage_failure") from None
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)
