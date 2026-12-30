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
    for case in cases:
        unit = "character" if case.language in character_languages else "word"
        row = summary.setdefault(case.language, {
            "unit": unit, "edits": 0, "reference_units": 0, "critical_errors": 0,
            "silence_cases": 0, "false_speech": 0,
        })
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
    for row in summary.values():
        reference_units = row["reference_units"]
        row["error_rate"] = row["edits"] / reference_units if reference_units else None
    return summary
