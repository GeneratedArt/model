"""Measure and score local adapter fixtures without a model, device or private audio."""

from dataclasses import replace
from hashlib import sha256
import json
from statistics import median
from time import monotonic_ns, perf_counter_ns
import tracemalloc

from local_decoders import PythonWhisper, WhisperCpp
from scoring import Case, score
from speech import ClipGrant, DecoderProfile, Request, Segment, correct, transcribe_verified

DURATION_MS = 300
PCM = b"\x00\x40" * (16 * DURATION_MS)
PHRASE = "trece pájaros"
PROFILE = DecoderProfile(
    "whisper-python", "fixture-weights", "fixture-runtime",
    "sha256:" + sha256(b"synthetic model").hexdigest(),
    "sha256:" + sha256(b"synthetic decoder").hexdigest(),
)


class ScriptedWhisper:
    def transcribe(self, audio, **options):
        assert len(audio) == len(PCM)
        assert options["task"] == "transcribe" and options["language"] == "es"
        return {"language": "es", "segments": [{"start": .01, "end": .25, "text": PHRASE, "avg_logprob": -.2}]}


def scripted_cpp(pcm, language, check):
    assert pcm.readonly and language == "es"
    check()
    yield Segment(10, 250, "es", PHRASE, decoder_log_probability=-.2)


def case(decoder, quiet: bool):
    pcm = bytearray(len(PCM)) if quiet else bytearray(PCM)
    now = lambda: monotonic_ns() // 1_000_000
    request = Request("fixture", "artist_brief", "es", DURATION_MS, 8_000_000, now()+5000)

    def done():
        pcm[:] = bytes(len(pcm))

    started = perf_counter_ns()
    draft = transcribe_verified(
        request, lambda *_: ClipGrant(DURATION_MS, True, done, memoryview(pcm)),
        decoder, lambda *_: True, now, lambda: False,
    )
    elapsed = perf_counter_ns() - started
    assert not any(pcm)
    expected = "" if quiet else PHRASE
    recognized = ", ".join(segment.text for segment in draft.segments)
    assert expected == recognized
    edit = None
    if not quiet:
        started = perf_counter_ns()
        corrected = correct(draft, 1, 0, "treinta pájaros")
        edit = perf_counter_ns() - started
        assert corrected.revision == 2
    return elapsed, edit, Case("es", expected, recognized, ("trece",) if expected else (), ("treinta",))


def benchmark():
    result = {}
    for decoder in (
        PythonWhisper(PROFILE, ScriptedWhisper(), lambda: tracemalloc.get_traced_memory()[1],
                      normalize=lambda pcm: pcm),
        WhisperCpp(replace(PROFILE, backend="whisper-cpp"), scripted_cpp,
                   lambda: tracemalloc.get_traced_memory()[1]),
    ):
        for _ in range(3):
            tracemalloc.start()
            case(decoder, False)
            tracemalloc.stop()
        tracemalloc.start()
        rows = [case(decoder, index % 5 == 0) for index in range(20)]
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        times = sorted(row[0] for row in rows)
        result[decoder.profile.backend] = {
            "fixture_decode_and_cleanup_p50_ms": round(median(times) / 1e6, 4),
            "fixture_decode_and_cleanup_p95_ms": round(times[18] / 1e6, 4),
            "fixture_edit_p50_ms": round(median(row[1] for row in rows if row[1] is not None) / 1e6, 4),
            "fixture_python_peak_allocated_bytes": peak,
            "fixture_cases": len(rows),
            "counters": score(tuple(row[2] for row in rows)),
        }
    return {"schema_version": 1, "evidence_class": "synthetic", "audio_duration_ms": DURATION_MS,
            "pcm_sha256": sha256(PCM).hexdigest(), "results": result}


if __name__ == "__main__":
    print(json.dumps(benchmark(), sort_keys=True))
