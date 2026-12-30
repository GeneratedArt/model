"""Fixture implementation of the proposed offline speech operation."""

from collections.abc import Callable, Iterable
from dataclasses import dataclass, replace
import re
from typing import Literal, Protocol

Ambiguity = Literal["number", "exclusion", "term", "clipped", "overlap"]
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


@dataclass(frozen=True)
class Segment:
    start_ms: int
    end_ms: int
    language: str
    text: str
    ambiguity: Ambiguity | None = None
    alternatives: tuple[str, ...] = ()


@dataclass(frozen=True)
class Transcript:
    revision: int
    segments: tuple[Segment, ...]
    non_speech: tuple[tuple[int, int], ...]
    model_version: str
    runtime_version: str
    evidence_class: Literal["synthetic"] = "synthetic"


class FixtureDecoder(Protocol):
    def __call__(self, handle: str, language: str | None) -> Iterable[Segment]: ...


def transcribe_local(
    request: Request,
    open_clip: Callable[[str, str], ClipGrant | None],
    decode: FixtureDecoder,
    now: Callable[[], int],
    cancelled: Callable[[], bool],
) -> Transcript:
    if (
        request.purpose != "artist_brief"
        or not re.fullmatch(r"[A-Za-z0-9_-]{1,96}", request.clip_handle)
        or (request.language is not None and not LANGUAGE.fullmatch(request.language))
        or type(request.max_duration_ms) is not int
        or not 1 <= request.max_duration_ms <= 60_000
        or type(request.max_memory_bytes) is not int
        or not 1 <= request.max_memory_bytes <= 8_000_000
        or type(request.deadline_ms) is not int
    ):
        raise SpeechError("invalid_request")

    def check() -> None:
        if cancelled():
            raise SpeechError("cancelled")
        if now() >= request.deadline_ms:
            raise SpeechError("deadline")

    check()
    grant = open_clip(request.clip_handle, request.purpose)
    if grant is None:
        raise SpeechError("denied")
    try:
        if grant.permitted is not True:
            raise SpeechError("denied")
        if not 0 < grant.duration_ms <= request.max_duration_ms:
            raise SpeechError("duration_out_of_bounds")
        check()
        output: list[Segment] = []
        end = 0
        used = 0
        gaps = []
        raw_count = 0
        for segment in decode(request.clip_handle, request.language):
            check()
            raw_count += 1
            if raw_count > 64:
                raise SpeechError("transcript_limit")
            if (
                not 0 <= segment.start_ms < segment.end_ms <= grant.duration_ms
                or not LANGUAGE.fullmatch(segment.language)
                or not segment.text.strip()
                or len(segment.text) > 2048
                or len(segment.alternatives) > 4
                or any(not item.strip() or len(item) > 128 for item in segment.alternatives)
                or segment.ambiguity not in (None, "number", "exclusion", "term", "clipped", "overlap")
            ):
                raise SpeechError("invalid_segment")
            used += len(segment.text.encode("utf-8")) + sum(len(item.encode("utf-8")) for item in segment.alternatives)
            if used > request.max_memory_bytes:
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
        return Transcript(1, tuple(output), tuple(gaps), "synthetic-segments-v1", "fixture-v1")
    finally:
        grant.release()


def correct(draft: Transcript, revision: int, index: int, text: str) -> Transcript:
    if revision != draft.revision:
        raise SpeechError("stale_transcript")
    if not 0 <= index < len(draft.segments) or not text.strip() or len(text) > 2048:
        raise SpeechError("invalid_correction")
    updated = replace(draft.segments[index], text=text, ambiguity=None, alternatives=())
    return replace(draft, revision=revision + 1, segments=(*draft.segments[:index], updated, *draft.segments[index + 1:]))


def confirm(draft: Transcript, revision: int) -> str:
    if revision != draft.revision:
        raise SpeechError("stale_transcript")
    if not draft.segments or any(segment.ambiguity is not None for segment in draft.segments):
        raise SpeechError("transcript_needs_review")
    return ", ".join(segment.text for segment in draft.segments)

def fixture_payload(draft: Transcript) -> dict:
    """Original-language fixture shape for review. The native wire operation is still pending."""
    return {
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
            }
            for i, segment in enumerate(draft.segments)
        ],
        "nonSpeech": [list(span) for span in draft.non_speech],
        "modelVersion": draft.model_version,
        "runtimeVersion": draft.runtime_version,
    }
