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

    @property
    def output_bytes(self) -> int:
        return self.width * self.height * self.frames * 3

    @property
    def identity(self) -> str:
        return digest(self.canonical)


MODES = {"direct-image", "text-to-video", "image-to-video"}
FAMILIES = {
    "direct-image": {"mock-tensor-v1", "local-diffusion-v1"},
    "text-to-video": {"mock-tensor-v1", "wan-video-v1"},
    "image-to-video": {"mock-tensor-v1", "wan-video-v1"},
}


def parse(data: bytes, *, mode_set: set[str]) -> Request:
    if type(data) is not bytes or len(data) > 8192:
        raise Refused("request_size")
    try:
        job = json.loads(data)
        if wire(job) != data:
            raise Refused("noncanonical_request")
    except (ValueError, RecursionError, UnicodeError) as error:
        raise Refused("invalid_request_wire") from error
    if not shape(job, "version mode brief prompt negatives shot width height frames fps seed control recipe limits rights"):
        raise Refused("unknown_request_setting")
    mode = job["mode"]
    if not token(mode) or mode not in MODES.intersection(mode_set) or not integer(job["version"], 1, 1):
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
        if not shape(control, "role artifact rights width height format") or not ref(control["artifact"]) or not ref(control["rights"]):
            raise Refused("control_rights_or_reference")
        roles = {"mask", "edge", "depth"} if mode == "direct-image" else {"image"} if mode == "image-to-video" else set()
        if not token(control["role"]) or control["role"] not in roles or control["format"] != ("rgb8" if mode == "image-to-video" else "gray8") or not integer(control["width"], w, w) or not integer(control["height"], h, h):
            raise Refused("control_shape_or_format")
        control = Control(**control)
    if mode == "image-to-video" and control is None:
        raise Refused("missing_image_condition")
    recipe = job["recipe"]
    if not shape(recipe,"family components library sampler steps guidance_milli precision device") or not token(recipe["family"]) or recipe["family"] not in FAMILIES[mode]:
        raise Refused("unknown_recipe")
    expected = "model encoder denoiser decoder tokenizer"
    components = recipe["components"]
    if not shape(components, expected) or not all(ref(value) for value in components.values()) or not ref(recipe["library"]) or not token(recipe["device"]):
        raise Refused("unpinned_recipe")
    if recipe["sampler"] not in ("euler-fixed","flow-euler") or recipe["precision"] not in ("fp32","fp16","bf16") or not integer(recipe["steps"],1,80) or not integer(recipe["guidance_milli"],0,20000):
        raise Refused("invalid_sampler")
    if recipe["family"] == "mock-tensor-v1" and (recipe["device"] != "fixture-cpu" or recipe["precision"] != "fp32"):
        raise Refused("invalid_mock_profile")
    limits = job["limits"]
    if not shape(limits, "peak_bytes working_bytes milliseconds") or not integer(limits["peak_bytes"],1,64*2**30) or not integer(limits["working_bytes"],w*h*frames*3,256*2**20) or not integer(limits["milliseconds"],1,300000):
        raise Refused("invalid_media_budget")
    return Request(mode,job["brief"],job["prompt"],tuple(negatives),job["shot"],w,h,frames,tuple(fps),seed,control,
        Recipe(**{**recipe, "components":tuple(sorted(components.items()))}), Limits(**limits), job["rights"],data)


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


class Worker(Protocol):
    evidence_class: str
    peak_bytes: int | None

    def frames(self, request: Request, control: bytes | None, check: Callable[[], None]) -> Iterator[bytes]: ...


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


def verified_frames(request: Request, result: Result, pixels: bytes) -> tuple[bytes, ...]:
    """Verify captured bytes before computing image or temporal scores."""
    mock = request.recipe.family == "mock-tensor-v1"
    if (
        result.request != request.identity or result.provenance != request.recipe
        or result.evidence_class != ("synthetic" if mock else "observed")
        or len(pixels) != request.output_bytes or digest(pixels) != result.digest
    ):
        raise Refused("artifact_evidence_mismatch")
    stride = request.width * request.height * 3
    frames = tuple(pixels[start:start+stride] for start in range(0, len(pixels), stride))
    if tuple(digest(frame) for frame in frames) != result.frames:
        raise Refused("artifact_evidence_mismatch")
    return frames


class MockTensor:
    evidence_class = "synthetic"

    def __init__(self) -> None:
        self.peak_bytes: int | None = None

    def frames(self, request: Request, control: bytes | None, check: Callable[[], None]) -> Iterator[bytes]:
        width, height = request.width, request.height
        base = bytes((20,30,44)) * width
        self.peak_bytes = width * height * 6 + (len(control) if control else 0)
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
                        if control is not None:
                            rgb=control[at*3:at*3+3] if request.mode == "image-to-video" else ink if control[at]>127 else base[col*3:col*3+3]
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
    model=dict(request.recipe.components)["model"]
    def authorize() -> Admission:
        proof=admit(request)
        if (proof is None or proof.request!=request.identity or proof.model!=model or proof.library!=request.recipe.library or
            proof.device!=request.recipe.device or proof.rights!=request.rights or proof.method!=request.mode or
            not math.isfinite(proof.expires_at) or proof.expires_at<=now() or proof.locality_enforced is not True or not ref(proof.supervisor)):
            raise Refused("admission_unverified")
        return proof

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
            control_bytes=None
            if request.control is not None:
                control_bytes=read_control(request.control)
                maximum=request.width*request.height*(3 if request.control.format=="rgb8" else 1)
                if type(control_bytes) is not bytes or len(control_bytes)!=maximum or digest(control_bytes)!=request.control.artifact:
                    raise Refused("control_bytes_mismatch")
            with tempfile.NamedTemporaryFile(dir=root,prefix=".media-work-",delete=False) as handle:
                temp=Path(handle.name)
                worker_frames: Iterable[bytes] = worker.frames(request,control_bytes,check)
                for frame in worker_frames:
                    check()
                    if type(frame) is not bytes or len(frame)!=request.width*request.height*3 or len(frame_hashes)>=request.frames:
                        raise Refused("invalid_engine_frame")
                    if worker.peak_bytes is not None and not integer(worker.peak_bytes,0,request.limits.peak_bytes):
                        raise Refused("out_of_memory")
                    frame_hashes.append(digest(frame))
                    checksum.update(frame)
                    handle.write(frame)
                if len(frame_hashes)!=request.frames:
                    raise Refused("truncated_engine_output")
                handle.flush()
            check()
            if not mock and worker.peak_bytes is None:
                raise Refused("resource_observation_missing")
            if proof.expires_at<=now():
                raise Refused("admission_unverified")
        check()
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
            () if mock else ("kernel-order","device-driver","precision"),worker.peak_bytes,int((now()-start)*1000),request.recipe)
    except MemoryError:
        raise Refused("out_of_memory") from None
    except OSError:
        raise Refused("local_storage_failure") from None
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)
