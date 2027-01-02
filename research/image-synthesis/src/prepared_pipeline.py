"""Adapt an operator-prepared local pipeline without loading a model or opening a connection."""

from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Any, Protocol

from media_port import Conditioning, Recipe, Refused, Request, digest, integer


class RGBImage(Protocol):
    mode: str
    size: tuple[int, int]

    def tobytes(self) -> bytes: ...


@dataclass(frozen=True)
class PreparedPipeline:
    """The host binds these ports to an offline, supervised and artifact-admitted engine."""
    mode: str
    recipe: Recipe
    generate: Callable[..., Any]
    read_prompt: Callable[[str], bytes]
    generator: Callable[[int], object]
    peak_memory: Callable[[], int | None]
    condition_image: Callable[[bytes, int, int], object] | None = None
    conditioning: str = "none"
    condition_guide: Callable[[bytes, int, int], object] | None = None


class PipelineWorker:
    evidence_class = "observed"

    def __init__(self, engine: PreparedPipeline, family: str, mode: str) -> None:
        self.engine = engine
        self.family = family
        self.mode = mode
        self.peak_bytes: int | None = None

    def validate(self, request: Request) -> None:
        if (
            request.mode != self.mode
            or request.mode != self.engine.mode
            or request.recipe.family != self.family
            or request.recipe != self.engine.recipe
        ):
            raise Refused("pipeline_profile_mismatch")
        if request.mode == "direct-image":
            role = request.control.role if request.control is not None else "image" if request.source is not None else "none"
            if (role != self.engine.conditioning or (role != "none" and request.version != 2)
                or (request.source is not None and self.engine.condition_image is None)
                or (request.control is not None and self.engine.condition_guide is None)):
                raise Refused("pipeline_control_unsupported")
        if request.mode == "image-to-video" and self.engine.condition_image is None:
            raise Refused("pipeline_control_unsupported")

    def frames(
        self, request: Request, control: bytes | Conditioning | None, check: Callable[[], None]
    ) -> Iterator[bytes]:
        self.validate(request)
        self.peak_bytes = None
        check()
        try:
            source = self.engine.read_prompt(request.prompt)
        except Exception:
            raise Refused("prompt_unavailable") from None
        if type(source) is not bytes or not 1 <= len(source) <= 8192 or digest(source) != request.prompt:
            raise Refused("prompt_bytes_mismatch")
        try:
            prompt = source.decode("utf-8", errors="strict")
        except UnicodeError:
            raise Refused("invalid_prompt_encoding") from None

        def step(_pipeline, _index, _timestep, tensors):
            check()
            return tensors

        keywords = {
            "prompt": prompt,
            "negative_prompt": ", ".join(term.removeprefix("no-").replace("-", " ")
                                         for term in request.negatives),
            "height": request.height,
            "width": request.width,
            "num_inference_steps": request.recipe.steps,
            "guidance_scale": request.recipe.guidance_milli / 1000,
            "callback_on_step_end": step,
            "output_type": "pil",
        }
        decoder = self.engine.condition_image
        if request.mode != "direct-image":
            keywords["num_frames"] = request.frames
        try:
            keywords["generator"] = self.engine.generator(request.seed)
            if request.mode == "image-to-video":
                if type(control) is not bytes or decoder is None:
                    raise Refused("missing_image_condition")
                keywords["image"] = decoder(control, request.width, request.height)
            elif request.mode == "direct-image" and self.engine.conditioning != "none":
                self.edit_arguments(request, control, keywords)
            output = self.engine.generate(**keywords)
            check()
            frames = output.images if request.mode == "direct-image" else self.video_frames(output)
            if type(frames) not in (tuple, list) or len(frames) != request.frames:
                raise Refused("invalid_pipeline_frames")
            observed_peak = self.engine.peak_memory()
            if observed_peak is None:
                raise Refused("resource_observation_missing")
            if not integer(observed_peak, 0, request.limits.peak_bytes):
                raise Refused("out_of_memory")
            self.peak_bytes = observed_peak
            for image in frames:
                check()
                yield self.rgb8(image, request)
        except (MemoryError, Refused):
            raise
        except Exception:
            raise Refused("pipeline_failure") from None

    def edit_arguments(self, request: Request, payload: bytes | Conditioning | None, keywords: dict) -> None:
        role = self.engine.conditioning
        decoder, decode_guide = self.engine.condition_image, self.engine.condition_guide
        if role in {"image", "mask"}:
            if not isinstance(payload, Conditioning) or payload.source is None or decoder is None or request.strength_milli is None:
                raise Refused("missing_image_condition")
            keywords["image"] = decoder(payload.source, request.width, request.height)
            keywords["strength"] = request.strength_milli / 1000
            if role == "image":
                # The img2img pipeline derives its size from the admitted RGB source.
                del keywords["width"], keywords["height"]
            else:
                if payload.guide is None or decode_guide is None:
                    raise Refused("missing_image_condition")
                keywords["mask_image"] = decode_guide(payload.guide, request.width, request.height)
        elif role in {"edge", "depth"}:
            if type(payload) is not bytes or decode_guide is None:
                raise Refused("missing_image_condition")
            keywords["image"] = decode_guide(payload, request.width, request.height)
        else:
            raise Refused("pipeline_control_unsupported")

    @staticmethod
    def video_frames(output: Any) -> list[RGBImage] | tuple[RGBImage, ...]:
        if type(output.frames) not in (tuple, list) or len(output.frames) != 1:
            raise Refused("invalid_pipeline_batch")
        return output.frames[0]

    @staticmethod
    def rgb8(image: RGBImage, request: Request) -> bytes:
        if image.mode != "RGB" or image.size != (request.width, request.height):
            raise Refused("invalid_pipeline_frame")
        return image.tobytes()
