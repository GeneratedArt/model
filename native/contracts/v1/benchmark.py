"""Measure fixture codec overhead on CPU, independently of any inference engine."""

import json
from pathlib import Path
import platform
import resource
import subprocess
import sys
import time

from frames import MAX_FRAME_BYTES, FrameError, decode

SAMPLES = 200
WARM_UPS = 3


def now() -> int:
    return time.perf_counter_ns()


def timing(values: list[int]) -> dict[str, float]:
    ordered = sorted(values)
    return {
        "p50_us": ordered[(len(ordered) - 1) // 2] / 1000,
        "p95_us": ordered[(95 * len(ordered) + 99) // 100 - 1] / 1000,
    }


def serve() -> None:
    while line := sys.stdin.buffer.readline(MAX_FRAME_BYTES + 1):
        if len(line) > MAX_FRAME_BYTES or not line.endswith(b"\n"):
            return
        try:
            decode(line)
        except FrameError:
            sys.stdout.buffer.write(b"invalid_frame\n")
        else:
            sys.stdout.buffer.write(b"ok\n")
        sys.stdout.buffer.flush()


def benchmark() -> None:
    vectors = json.loads((Path(__file__).parent / "fixtures" / "frames.json").read_text(encoding="utf-8"))
    wire = next(vector for vector in vectors if vector["name"] == "invoke")["wire"].encode()
    direct = []
    for _ in range(SAMPLES):
        started = now()
        decode(wire)
        direct.append(now() - started)

    def verify(child: subprocess.Popen, payload: bytes, expected: bytes) -> int:
        started = now()
        child.stdin.write(payload)
        child.stdin.flush()
        if child.stdout.readline() != expected:
            raise RuntimeError("fixture response mismatch")
        return now() - started

    cold = []
    command = [sys.executable, "-B", __file__, "--fixture-child"]
    for _ in range(10):
        started = now()
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
            verify(child, wire, b"ok\n")
            cold.append(now() - started)
            child.stdin.close()
        if child.returncode != 0:
            raise RuntimeError("fixture child failed")
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        for _ in range(WARM_UPS):
            verify(child, wire, b"ok\n")
        warm = [verify(child, wire, b"ok\n") for _ in range(SAMPLES)]
        verify(child, b"{\n", b"invalid_frame\n")
        verify(child, wire, b"ok\n")
        child.stdin.close()
    if child.returncode != 0:
        raise RuntimeError("fixture child failed")
    print(json.dumps({
        "evidence_class": "synthetic",
        "platform": platform.system(),
        "arch": platform.machine(),
        "python": platform.python_version(),
        "direct": timing(direct),
        "child_cold": timing(cold),
        "child_warm": timing(warm),
        "child_max_rss_kib": resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss if sys.platform == "linux" else None,
        "unsupported_comparisons": ["rust", "metal", "cuda"],
        "invalid_then_valid_frame": "passed",
        "frame_bytes": len(wire),
        "warm_samples": SAMPLES,
        "cold_samples": len(cold),
    }, sort_keys=True))


if __name__ == "__main__":
    if sys.argv[1:] == ["--fixture-child"]:
        serve()
    elif not sys.argv[1:]:
        benchmark()
    else:
        raise SystemExit("invalid_argument")
