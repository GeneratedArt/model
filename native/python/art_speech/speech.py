"""Fixture implementation of the proposed offline speech operation."""

from collections.abc import Callable, Iterable
from dataclasses import dataclass, replace
import re
from math import isfinite
from typing import Literal, Protocol

Ambiguity = Literal["number", "exclusion", "term", "clipped", "overlap", "low_signal"]
LANGUAGE = re.compile(r"[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,3}")


class SpeechError(Exception):
    """Stable reason only. No raw clip, path, transcript, or model output."""


@dataclass(frozen=True)
class Request:
    clip_handle: str
    purpose: str
    language: str | None
    max_duration_ms: int
    max_memory_bytes: int
    deadline_ms: int


@dataclass(frozen=True)
class ClipGrant:
    duration_ms: int
    permitted: bool
    release: Callable[[], None]
    pcm16_mono_16khz: memoryview | None = None


@dataclass(frozen=True)
class Segment:
    start_ms: int
    end_ms: int
    language: str
    text: str
    ambiguity: Ambiguity | None = None
    alternatives: tuple[str, ...] = ()
    decoder_log_probability: float | None = None


@dataclass(frozen=True)
class Transcript:
    revision: int
    segments: tuple[Segment, ...]
    non_speech: tuple[tuple[int, int], ...]
    model_version: str
    runtime_version: str
    evidence_class: Literal["synthetic", "observed"] = "synthetic"


class FixtureDecoder(Protocol):
    def __call__(self, handle: str, language: str | None) -> Iterable[Segment]: ...


@dataclass(frozen=True)
class DecoderProfile:
    backend: Literal["whisper-python", "whisper-cpp"]
    model_version: str
    runtime_version: str
    weights_digest: str
    decoder_digest: str


class LocalDecoder(Protocol):
    profile: DecoderProfile

    def frames(self, pcm: memoryview, language: str | None, check: Callable[[], None]) -> Iterable[Segment]: ...
    def peak_memory_bytes(self) -> int | None: ...


def transcribe_local(
    request: Request,
    open_clip: Callable[[str, str], ClipGrant | None],
    decode: FixtureDecoder,
    now: Callable[[], int],
    cancelled: Callable[[], bool],
) -> Transcript:
    return _transcribe(request, open_clip, lambda _, check: decode(request.clip_handle, request.language), now, cancelled)


def transcribe_verified(
    request: Request,
    open_clip: Callable[[str, str], ClipGrant | None],
    decoder: LocalDecoder,
    approved: Callable[[Request, DecoderProfile], bool],
    now: Callable[[], int],
    cancelled: Callable[[], bool],
) -> Transcript:
    """Use a prepared decoder inside an independently authorized local runtime."""
    profile = decoder.profile
    if (
        profile.backend not in ("whisper-python", "whisper-cpp")
        or not all(re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", item) for item in (profile.model_version, profile.runtime_version))
        or not all(re.fullmatch(r"sha256:[a-f0-9]{64}", item) for item in (profile.weights_digest, profile.decoder_digest))
    ):
        raise SpeechError("invalid_decoder_profile")

    def authorize() -> None:
        try:
            allowed = approved(request, profile) is True
        except Exception:
            allowed = False
        if not allowed:
            raise SpeechError("local_runtime_unverified")

    def decode(grant: ClipGrant, check: Callable[[], None]) -> Iterable[Segment]:
        authorize()
        pcm = grant.pcm16_mono_16khz
        if (pcm is None or pcm.format != "B" or pcm.ndim != 1 or not pcm.c_contiguous
            or pcm.nbytes == 0 or pcm.nbytes % 2 or pcm.nbytes // 32 != grant.duration_ms):
            raise SpeechError("invalid_normalized_audio")
        if pcm.nbytes > request.max_memory_bytes:
            raise SpeechError("audio_budget_exceeded")
        if not any(pcm):
            check()
            authorize()
            return
        yield from decoder.frames(pcm.toreadonly(), request.language, check)
        peak = decoder.peak_memory_bytes()
        if type(peak) is not int or peak <= 0 or peak > request.max_memory_bytes:
            raise SpeechError("decoder_memory_unverified")
        authorize()

    return _transcribe(request, open_clip, decode, now, cancelled, profile=profile, before_open=authorize)


def _transcribe(
    request: Request,
    open_clip: Callable[[str, str], ClipGrant | None],
    decode: Callable[[ClipGrant, Callable[[], None]], Iterable[Segment]],
    now: Callable[[], int],
    cancelled: Callable[[], bool],
    *,
    profile: DecoderProfile | None = None,
    before_open: Callable[[], None] | None = None,
) -> Transcript:
    if (
        request.purpose != "artist_brief"
        or not re.fullmatch(r"[A-Za-z0-9_-]{1,96}", request.clip_handle)
        or (request.language is not None and not LANGUAGE.fullmatch(request.language))
        or type(request.max_duration_ms) is not int
        or not 1 <= request.max_duration_ms <= 60_000
        or type(request.max_memory_bytes) is not int
        or not 1 <= request.max_memory_bytes <= (64 * 2**30 if profile else 8_000_000)
        or type(request.deadline_ms) is not int
    ):
        raise SpeechError("invalid_request")

    def check() -> None:
        if cancelled():
            raise SpeechError("cancelled")
        if now() >= request.deadline_ms:
            raise SpeechError("deadline")

    check()
    if before_open is not None:
        before_open()
    try:
        grant = open_clip(request.clip_handle, request.purpose)
    except Exception:
        raise SpeechError("clip_unavailable") from None
    if grant is None:
        raise SpeechError("denied")
    try:
        if grant.permitted is not True:
            raise SpeechError("denied")
        if type(grant.duration_ms) is not int or not 0 < grant.duration_ms <= request.max_duration_ms:
            raise SpeechError("duration_out_of_bounds")
        check()
        output: list[Segment] = []
        end = 0
        used = 0
        gaps = []
        raw_count = 0
        for segment in decode(grant, check):
            check()
            raw_count += 1
            if raw_count > 64:
                raise SpeechError("transcript_limit")
            if (
                type(segment.start_ms) is not int or type(segment.end_ms) is not int
                or not 0 <= segment.start_ms < segment.end_ms <= grant.duration_ms
                or not LANGUAGE.fullmatch(segment.language)
                or not segment.text.strip()
                or len(segment.text) > 2048
                or len(segment.alternatives) > 4
                or any(not item.strip() or len(item) > 128 for item in segment.alternatives)
                or segment.ambiguity not in (None, "number", "exclusion", "term", "clipped", "overlap", "low_signal")
                or (segment.decoder_log_probability is not None and (
                    type(segment.decoder_log_probability) not in (float, int)
                    or not isfinite(segment.decoder_log_probability)
                    or not -100 <= segment.decoder_log_probability <= 0
                ))
            ):
                raise SpeechError("invalid_segment")
            used += len(segment.text.encode("utf-8")) + sum(len(item.encode("utf-8")) for item in segment.alternatives)
            if used > min(request.max_memory_bytes, 131_072):
                raise SpeechError("transcript_limit")
            if output and segment == output[-1]:
                continue
            if segment.start_ms < end:
                # Duplicate overlap can be removed. Distinct overlap needs explicit review.
                if segment.end_ms <= end:
                    raise SpeechError("unresolved_overlap")
                segment = replace(segment, start_ms=end, ambiguity="overlap")
            if segment.start_ms > end:
                gaps.append((end, segment.start_ms))
            output.append(segment)
            end = segment.end_ms
        if end < grant.duration_ms:
            gaps.append((end, grant.duration_ms))
        check()
        if profile is not None:
            return Transcript(1, tuple(output), tuple(gaps), profile.model_version, profile.runtime_version, "observed")
        return Transcript(1, tuple(output), tuple(gaps), "synthetic-segments-v1", "fixture-v1")
    except SpeechError:
        raise
    except Exception:
        raise SpeechError("decoder_failed") from None
    finally:
        try:
            grant.release()
        except Exception:
            raise SpeechError("clip_release_failed") from None


def correct(draft: Transcript, revision: int, index: int, text: str) -> Transcript:
    if revision != draft.revision:
        raise SpeechError("stale_transcript")
    if not 0 <= index < len(draft.segments) or not text.strip() or len(text) > 2048:
        raise SpeechError("invalid_correction")
    updated = replace(draft.segments[index], text=text, ambiguity=None, alternatives=(), decoder_log_probability=None)
    return replace(draft, revision=revision + 1, segments=(*draft.segments[:index], updated, *draft.segments[index + 1:]))


def confirm(draft: Transcript, revision: int) -> str:
    if revision != draft.revision:
        raise SpeechError("stale_transcript")
    if not draft.segments or any(segment.ambiguity is not None for segment in draft.segments):
        raise SpeechError("transcript_needs_review")
    return ", ".join(segment.text for segment in draft.segments)

def transcript_payload(draft: Transcript) -> dict:
    """Private host-to-review payload. It contains original-language text and no audio."""
    return {
        "schemaVersion": 1,
        "revision": draft.revision,
        "evidenceClass": draft.evidence_class,
        "segments": [
            {
                "id": f"segment-{i + 1}",
                "startMs": segment.start_ms,
                "endMs": segment.end_ms,
                "language": segment.language,
                "text": segment.text,
                "ambiguity": segment.ambiguity,
                "alternatives": list(segment.alternatives),
                "uncertainty": {"kind": "unavailable"} if segment.decoder_log_probability is None else {
                    "kind": "decoder_log_probability", "value": segment.decoder_log_probability,
                },
            }
            for i, segment in enumerate(draft.segments)
        ],
        "nonSpeech": [list(span) for span in draft.non_speech],
        "modelVersion": draft.model_version,
        "runtimeVersion": draft.runtime_version,
    }


fixture_payload = transcript_payload
