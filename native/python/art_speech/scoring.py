"""Content-free counters for independently reviewed transcription fixtures."""

from dataclasses import dataclass
import re
import unicodedata


@dataclass(frozen=True)
class Case:
    language: str
    reference: str
    transcript: str
    required: tuple[str, ...] = ()
    forbidden: tuple[str, ...] = ()
    duration_ms: int | None = None
    decoding_ms: int | None = None
    correction_ms: int | None = None
    peak_memory_bytes: int | None = None


def words(text: str) -> list[str]:
    return re.findall(r"[^\W_]+(?:[.,][0-9]+)?", unicodedata.normalize("NFC", text).casefold())


def edits(expected: list[str], actual: list[str]) -> int:
    previous = list(range(len(actual) + 1))
    for index, expected_token in enumerate(expected, 1):
        row = [index]
        for j, actual_token in enumerate(actual, 1):
            row.append(min(row[-1] + 1, previous[j] + 1, previous[j - 1] + (expected_token != actual_token)))
        previous = row
    return previous[-1]


def score(cases: tuple[Case, ...], *, character_languages: frozenset[str] = frozenset()) -> dict[str, dict]:
    summary = {}
    measurements = {}
    for case in cases:
        unit = "character" if case.language in character_languages else "word"
        row = summary.setdefault(case.language, {
            "unit": unit, "edits": 0, "reference_units": 0, "critical_errors": 0,
            "silence_cases": 0, "false_speech": 0,
        })
        measured = measurements.setdefault(case.language, [])
        for value in (case.duration_ms, case.decoding_ms, case.correction_ms, case.peak_memory_bytes):
            if value is not None and (type(value) is not int or value < 0):
                raise ValueError("invalid_speech_measurement")
        measured.append(case)
        expected_words, actual_words = words(case.reference), words(case.transcript)
        expected = list("".join(expected_words)) if unit == "character" else expected_words
        actual = list("".join(actual_words)) if unit == "character" else actual_words
        if expected:
            row["edits"] += edits(expected, actual)
            row["reference_units"] += len(expected)
        else:
            row["silence_cases"] += 1
            row["false_speech"] += bool(actual)
        bounded = " " + " ".join(actual_words) + " "
        row["critical_errors"] += sum(
            " " + " ".join(words(phrase)) + " " not in bounded for phrase in case.required
        )
        row["critical_errors"] += sum(
            " " + " ".join(words(phrase)) + " " in bounded for phrase in case.forbidden
        )
    for language, row in summary.items():
        reference_units = row["reference_units"]
        row["error_rate"] = row["edits"] / reference_units if reference_units else None
        cohort = measurements[language]
        real_time = [(case.decoding_ms, case.duration_ms) for case in cohort
                     if case.decoding_ms is not None and case.duration_ms]
        corrections = [case.correction_ms for case in cohort if case.correction_ms is not None]
        memory = [case.peak_memory_bytes for case in cohort if case.peak_memory_bytes is not None]
        row["real_time_factor"] = (sum(elapsed for elapsed, _ in real_time) /
                                   sum(duration for _, duration in real_time)) if real_time else None
        row["mean_correction_ms"] = sum(corrections) / len(corrections) if corrections else None
        row["peak_memory_bytes"] = max(memory, default=None)
        row["measured_cases"] = {"decoding": len(real_time), "correction": len(corrections), "memory": len(memory)}
    return summary
