"""Native v1 stdio worker for the CPU fixture and authorized local GGUF."""

import json
import os
from pathlib import Path
from select import select
import sys
from time import monotonic

# Isolated Python deliberately omits the script directory from sys.path.
HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parents[1] / "contracts" / "v1")]
from fixture_adapter import Chunk, FixtureError, load_fixture, read_fixture
from frames import FrameError, MAX_FRAME_BYTES, decode, encode

IDENTITY_KEYS = ("model_id", "revision", "artifact_digest", "tokenizer_digest")
MAX_CONTEXT = 128
MAX_OUTPUT = 16


def request(fd: int) -> tuple[bytes, bytes]:
    pending = bytearray()
    while len(pending) < MAX_FRAME_BYTES:
        part = os.read(fd, min(8192, MAX_FRAME_BYTES - len(pending)))
        if not part:
            break
        pending.extend(part)
        newline = pending.find(b"\n")
        if newline >= 0:
            return bytes(pending[: newline + 1]), bytes(pending[newline + 1:])
    raise FrameError("invalid_frame")


def run(profile: tuple[str, ...] = ()) -> int:
    try:
        wire, leftover = request(0)
        call = decode(wire)
    except (FrameError, OSError):
        # No request ID was verified. The supervisor handles the failed exchange.
        return 2
    request_id = call["request_id"]

    def send(kind: str, **fields: object) -> None:
        sys.stdout.buffer.write(encode(dict(
            protocol_version=1, request_id=request_id, type=kind, **fields
        )))
        sys.stdout.buffer.flush()

    def cancelled() -> bool:
        nonlocal leftover
        if select([0], [], [], 0)[0]:
            data = os.read(0, MAX_FRAME_BYTES)
            if not data:
                return True
            leftover += data
        if len(leftover) > MAX_FRAME_BYTES:
            raise FrameError("invalid_frame")
        if b"\n" not in leftover:
            return False
        frame = decode(leftover)
        if frame["type"] != "cancel" or frame["request_id"] != request_id:
            raise FrameError("invalid_frame")
        return True

    if call["type"] == "probe":
        send("capabilities", backend="fixture", status="synthetic", devices=["cpu"])
        return 0
    if call["type"] != "invoke":
        send("error", code="invalid_frame")
        return 0

    deadline = monotonic() + call["deadline_ms"] / 1000
    try:
        if profile:
            from llama_adapter import launch
            path, namespace, version, runtime_digest = profile
            identity = call["identity"]
            if (identity["adapter_id"] != "llama-cpp-cpu"
                    or identity["artifact_digest"] != identity["tokenizer_digest"]
                    or not 1 <= call["max_output_tokens"] <= 512
                    or not 1 <= call["context_limit"] <= 4096
                    or len(call["messages"]) != 1 or call["messages"][0]["role"] != "user"):
                raise FixtureError("unavailable")
            for event in launch(path, identity["artifact_digest"], namespace,
                                (version, runtime_digest), call, monotonic, cancelled):
                if isinstance(event, Chunk):
                    send("chunk", sequence=event.sequence, text=event.text)
                else:
                    if event.output_tokens == 0:
                        raise FixtureError("worker_failure")
                    send("result", finish=event.finish, evidence_class=event.evidence_class,
                         usage={"input_tokens": event.input_tokens, "output_tokens": event.output_tokens},
                         latency={"elapsed_ms": event.elapsed_ms, "first_token_ms": event.first_token_ms})
            return 0
        identity = call["identity"]
        if identity["adapter_id"] != "fixture":
            raise FixtureError("unavailable")
        root = HERE / "fixtures"
        messages = tuple(message["content"] for message in call["messages"])
        studio = identity["model_id"] == "tiny-studio"
        task = messages[0] if studio and len(messages) == 1 else None
        if studio and task not in {"source-symbol", "palette"}:
            raise FixtureError("unavailable")
        manifest = json.loads(read_fixture(root, "studio-manifest.json" if studio else "manifest.json"))
        if (
            manifest.get("schema_version") != 1
            or manifest.get("backend") != "fixture"
            or manifest.get("max_context") != MAX_CONTEXT
            or manifest.get("max_output_tokens") != MAX_OUTPUT
            or manifest.get("license_evidence") != "repository_authored_fixture"
            or any(manifest.get(key) != identity[key] for key in IDENTITY_KEYS)
        ):
            raise FixtureError("artifact_mismatch")
        adapter = load_fixture(root, identity["artifact_digest"], identity["tokenizer_digest"], task)
        for event in adapter.generate(
            messages,
            call["max_output_tokens"], call["context_limit"], deadline, monotonic, cancelled
        ):
            if isinstance(event, Chunk):
                send("chunk", sequence=event.sequence, text=event.text)
            else:
                send(
                    "result", finish=event.finish, evidence_class="synthetic",
                    usage={"input_tokens": event.input_tokens, "output_tokens": event.output_tokens},
                    latency={"elapsed_ms": event.elapsed_ms, "first_token_ms": event.first_token_ms}
                )
    except FrameError:
        send("error", code="invalid_frame")
    except FixtureError as error:
        send("error", code=error.code)
    except (OSError, ValueError, AttributeError, RecursionError):
        send("error", code="artifact_mismatch")
    except (ImportError, RuntimeError, MemoryError):
        send("error", code="worker_failure")
    return 0


if __name__ == "__main__":
    try:
        args = tuple(sys.argv[1:])
        if args == ("--llama-package",):
            from llama_adapter import package_identity
            try:
                version, digest = package_identity()
                print(json.dumps({"runtime_version": version, "runtime_digest": digest}))
                status = 0
            except (OSError, ImportError, FixtureError):
                status = 2
        elif len(args) == 6 and args[0] == "--gguf-check":
            from llama_adapter import inspect_artifact
            _, path, namespace, version, runtime_digest, weights = args
            try:
                size = inspect_artifact(path, weights, namespace, (version, runtime_digest))
                print(json.dumps({"status": "verified", "size_bytes": size}))
            except FixtureError as error:
                print(json.dumps({"status": error.code}))
            except OSError:
                print(json.dumps({"status": "artifact_mismatch"}))
            status = 0
        elif len(args) == 5 and args[0] == "--gguf":
            status = run(args[1:])
        else:
            status = run() if not args else 2
    except BrokenPipeError:
        status = 1
    raise SystemExit(status)
