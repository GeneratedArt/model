"""Opt-in adapters for already prepared, host-verified local Whisper engines."""

from collections.abc import Callable, Iterable, Mapping
from math import isfinite
import re
from typing import Protocol

from speech import Ambiguity, DecoderProfile, Segment, SpeechError

NUMBER = re.compile(r"\b(?:\d+(?:[.,]\d+)?|three|thirteen|thirty|six|trece|treinta|tres|seis|trois|treize|trente)\b", re.I)
EXCLUSION = re.compile(r"\b(?:no|never|not|sin|sans|pas)\b", re.I)
TERM = re.compile(
    r"\b(?:[234]d|wgsl|glsl|shader|shaders|nuanceur|p5|quaternion|fourier|"
    r"left|right|izquierda|derecha|gauche|droite|red|green|blue|rojo|verde|azul|"
    r"rouge|vert|bleu)\b", re.I
)
COUNT_ALTERNATIVES = {
    "thirteen": "thirty", "thirty": "thirteen",
    "trece": "treinta", "treinta": "trece",
    "treize": "trente", "trente": "treize",
}
SILENCE = {"[silence]", "(silence)", "[music]", "[noise]", "[inaudible]"}


def ambiguity(text: str, score: float | None) -> Ambiguity | None:
    if EXCLUSION.search(text):
        return "exclusion"
    if NUMBER.search(text):
        return "number"
    if TERM.search(text):
        return "term"
    return "low_signal" if score is not None and score < -1 else None


class WhisperModel(Protocol):
    def transcribe(self, audio, **options) -> Mapping: ...


def whisper_samples(pcm: memoryview):
    # NumPy belongs to the reviewed local runtime, not to the fixture lane.
    from numpy import float32, frombuffer

    audio = frombuffer(pcm, dtype="<i2").astype(float32)
    audio /= 32768
    return audio


class PythonWhisper:
    def __init__(
        self,
        profile: DecoderProfile,
        model: WhisperModel,
        peak: Callable[[], int | None],
        hints: tuple[str, ...] = (),
        normalize: Callable[[memoryview], object] = whisper_samples,
    ):
        if profile.backend != "whisper-python" or len(hints) > 16 or any(
            type(hint) is not str or not re.fullmatch(r"[\w -]{1,48}", hint) for hint in hints
        ):
            raise SpeechError("invalid_whisper_profile")
        self.profile = profile
        self._model = model
        self.peak_memory_bytes = peak
        self._hints = hints
        self._normalize = normalize

    def frames(self, pcm: memoryview, language: str | None, check: Callable[[], None]) -> Iterable[Segment]:
        check()
        audio = self._normalize(pcm)
        try:
            result = self._model.transcribe(
                audio, task="transcribe", language=language.split("-")[0] if language else None,
                fp16=False, temperature=0.0, condition_on_previous_text=False, verbose=None,
                initial_prompt=" ".join(self._hints) if self._hints else None,
            )
        finally:
            if self._normalize is whisper_samples:
                audio.fill(0)
        check()
        if not isinstance(result, Mapping):
            raise SpeechError("invalid_whisper_result")
        detected = result.get("language")
        if type(detected) is not str:
            raise SpeechError("missing_source_language")
        rows = result.get("segments")
        if type(rows) is not list:
            raise SpeechError("invalid_whisper_result")
        limit = pcm.nbytes // 32
        for row in rows:
            check()
            if not isinstance(row, Mapping):
                raise SpeechError("invalid_whisper_segment")
            text = row.get("text")
            if type(text) is not str:
                raise SpeechError("invalid_whisper_segment")
            text = text.strip()
            if not text or text.casefold() in SILENCE:
                continue
            start, end = row.get("start"), row.get("end")
            if any(type(value) not in (int, float) or not isfinite(value) for value in (start, end)):
                raise SpeechError("invalid_whisper_segment")
            start_ms = round(start * 1000)
            end_ms = min(round(end * 1000), limit)
            if start_ms >= limit or end_ms <= start_ms:
                continue
            score = row.get("avg_logprob")
            if score is not None and (type(score) not in (int, float) or not isfinite(score) or not -100 <= score <= 0):
                raise SpeechError("invalid_whisper_segment")
            quiet = row.get("no_speech_prob")
            if quiet is not None and (type(quiet) not in (int, float) or not isfinite(quiet) or not 0 <= quiet <= 1):
                raise SpeechError("invalid_whisper_segment")
            if quiet is not None and quiet >= .6 and (score is None or score < -1):
                continue
            review = "clipped" if round(end * 1000) > limit else ambiguity(text, score)
            alternatives = ()
            if review == "number":
                count = NUMBER.search(text)
                if count and (substitute := COUNT_ALTERNATIVES.get(count.group().casefold())):
                    alternatives = (text[:count.start()] + substitute + text[count.end():],)
            yield Segment(start_ms, end_ms, detected, text, review, alternatives, score)


class WhisperCpp:
    """Bind the host's whisper.cpp worker to the same PCM and timed segment envelope."""

    def __init__(
        self,
        profile: DecoderProfile,
        decode: Callable[[memoryview, str | None, Callable[[], None]], Iterable[Segment]],
        peak: Callable[[], int | None],
    ):
        if profile.backend != "whisper-cpp":
            raise SpeechError("invalid_whisper_profile")
        self.profile = profile
        self._decode = decode
        self.peak_memory_bytes = peak

    def frames(self, pcm: memoryview, language: str | None, check: Callable[[], None]) -> Iterable[Segment]:
        for segment in self._decode(pcm, language, check):
            check()
            if segment.text.strip().casefold() in SILENCE or not segment.text.strip():
                continue
            yield Segment(segment.start_ms, segment.end_ms, segment.language, segment.text,
                          segment.ambiguity or ambiguity(segment.text, segment.decoder_log_probability),
                          segment.alternatives, segment.decoder_log_probability)
