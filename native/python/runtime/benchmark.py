"""Measure the synthetic fixture over direct stdio and the Linux supervisor."""

import argparse
import json
import math
import os
from pathlib import Path
import platform
from select import select
from statistics import median
import subprocess
import sys
import tempfile
from time import perf_counter

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "contracts" / "v1"))
from frames import decode, encode

MANIFEST = json.loads((HERE / "fixtures/studio-manifest.json").read_bytes())
IDENTITY = {
    key: MANIFEST[key]
    for key in ("model_id", "revision", "artifact_digest", "tokenizer_digest")
}


def invoke(index: int, task: str) -> bytes:
    return encode({
        "protocol_version": 1, "type": "invoke", "request_id": f"bench-{index}",
        "identity": {"adapter_id": "fixture", **IDENTITY},
        "deadline_ms": 2000, "context_limit": 128, "max_output_tokens": 16,
        "operation": "generate", "messages": [{"role": "user", "content": task}],
    })


def measure(command: list[str], index: int, task: str) -> tuple[float, float, int, int]:
    request = invoke(index, task)
    started = perf_counter()
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, env={}) as process:
        process.stdin.write(request)
        process.stdin.flush()
        if not select([process.stdout], [], [], 5)[0]:
            process.stdin.close()
            process.wait(5)
            raise RuntimeError("no response before benchmark deadline")
        first = process.stdout.readline()
        first_ms = (perf_counter() - started) * 1000
        remaining = process.stdout.read(262_144)
        _, status, usage = os.wait4(process.pid, 0)
        process.returncode = os.waitstatus_to_exitcode(status)
        total_ms = (perf_counter() - started) * 1000

    expected = {"palette": "#123C53 #EAB64A #F4F0E7", "source-symbol": "fixture.ts:12 paintShape"}
    if process.returncode != 0:
        raise RuntimeError(f"fixture child exited {process.returncode}")
    frames = [decode(line) for line in (first + remaining).splitlines(keepends=True)]
    chunks, terminal = frames[:-1], frames[-1]
    if (
        any(frame["request_id"] != f"bench-{index}" for frame in frames)
        or any(frame["type"] != "chunk" or frame["sequence"] != i for i, frame in enumerate(chunks))
        or terminal["type"] != "result" or terminal["evidence_class"] != "synthetic"
        or terminal["usage"]["output_tokens"] != len(chunks)
        or "".join(frame["text"] for frame in chunks) != expected[task]
    ):
        raise RuntimeError("unexpected fixture result")
    return first_ms, total_ms, len(chunks), usage.ru_maxrss


def teardown(supervisor: str, python: str) -> None:
    """Verify process disposal and OS network isolation against our own probe only."""
    with tempfile.TemporaryDirectory() as root:
        worker = Path(root) / "probe.py"
        worker.write_text(
            "import os, resource, sys, time\n"
            "sys.stdin.buffer.readline()\n"
            "print(os.getpid(), os.readlink('/proc/self/ns/net'), "
            "resource.getrlimit(resource.RLIMIT_AS)[0], flush=True)\n"
            "time.sleep(60)\n",
            encoding="utf-8",
        )
        for cancel in (True, False):
            with subprocess.Popen(
                [supervisor, python, str(worker)], stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, env={}
            ) as process:
                process.stdin.write(encode({"protocol_version": 1, "type": "probe", "request_id": "probe"}))
                process.stdin.flush()
                if not select([process.stdout], [], [], 3)[0]:
                    process.stdin.close()
                    process.wait(5)
                    raise RuntimeError("probe did not start")
                pid, namespace, address_space = process.stdout.readline().decode().split()
                if cancel:
                    process.stdin.close()
                if (
                    process.wait(5) != 72
                    or Path(f"/proc/{pid}").exists()
                    or namespace == os.readlink("/proc/self/ns/net")
                    or int(address_space) != 256 * 1024 * 1024
                ):
                    raise RuntimeError("isolation, cancellation or deadline was not confirmed")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--supervisor", required=True, type=Path)
    args = parser.parse_args()
    if sys.platform != "linux":
        parser.error("Linux is required to observe the supervisor profile")
    python = str(Path(sys.executable).resolve())
    supervisor = str(args.supervisor.resolve(strict=True))
    worker = str(HERE / "worker.py")
    report = {}
    for method, command in (
        ("direct", [python, "-I", "-B", worker]),
        ("supervised", [supervisor, python, worker]),
    ):
        cold_ms = measure(command, 0, "palette")[1]
        for index in range(3):
            measure(command, index + 1, "palette")
        rows = [measure(command, index + 4, ("palette", "source-symbol")[index % 2]) for index in range(20)]
        sorted_ms = sorted(row[1] for row in rows)
        report[method] = {
            "first_process_ms": round(cold_ms, 2),
            "first_chunk_p50_ms": round(median(row[0] for row in rows), 2),
            "exchange_p50_ms": round(median(sorted_ms), 2),
            "exchange_p95_ms": round(sorted_ms[math.ceil(0.95 * len(rows)) - 1], 2),
            "fixture_tokens_per_second": round(1000 * sum(row[2] for row in rows) / sum(sorted_ms), 2),
            "peak_process_rss_kib": max(row[3] for row in rows),
            "warmups": 3,
            "measured": len(rows),
        }
    teardown(supervisor, python)
    print(json.dumps({
        "evidence_class": "synthetic", "python": platform.python_version(),
        "host": f"{platform.system()} {platform.machine()}",
        "identity": IDENTITY, "results": report,
        "network_namespace": "observed_distinct", "address_space_cap_bytes": 256 * 1024 * 1024,
        "worker_reaped_after_cancellation": True, "worker_reaped_after_deadline": True,
    }, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
