"""One private Whisper request in an operator-supervised, offline Linux worker."""

from collections.abc import Callable
from hashlib import sha256
from importlib.metadata import distribution, version
import json
import os
from pathlib import Path
import re
import resource
import stat
import sys
from time import time_ns

# -I drops script directories. Only restore this worker's own directory.
if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from local_decoders import PythonWhisper
from speech import ClipGrant, DecoderProfile, Request, SpeechError, transcript_payload, transcribe_verified

MAX_HEADER = 4096
MAX_PCM = 60_000 * 32
MAX_WEIGHTS = 6 * 2**30
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
LABEL = re.compile(r"[A-Za-z0-9_.-]{1,64}")
PACKAGE_VERSION = re.compile(r"[A-Za-z0-9_.+!-]{1,64}")
NAMESPACE = re.compile(r"net:\[[0-9]+\]")


def now_ms():
    return time_ns() // 1_000_000


def fail(reason):
    raise SpeechError(reason)


def _closed(value, fields):
    return type(value) is dict and set(value) == set(fields.split())


def _json(raw):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                fail("duplicate_worker_field")
            result[key] = value
        return result

    return json.loads(raw, object_pairs_hook=unique)


def _digest(value):
    return type(value) is str and DIGEST.fullmatch(value) is not None


def _integer(value, low, high):
    return type(value) is int and low <= value <= high


def _outside_git(path):
    resolved = path.parent.resolve(strict=True)
    if resolved != path.parent or any((parent / ".git").exists() for parent in (resolved, *resolved.parents)):
        fail("private_installation_required")


def _private_file(location, limit):
    if type(location) is not str or not Path(location).is_absolute():
        fail("private_installation_required")
    path = Path(location)
    _outside_git(path)
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077
                or not 1 <= info.st_size <= limit):
            fail("private_installation_required")
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def _stable_digest(file):
    start = os.fstat(file.fileno())
    hashed = sha256()
    remaining = start.st_size
    while remaining:
        block = file.read(min(remaining, 1024 * 1024))
        if not block:
            fail("artifact_changed")
        hashed.update(block)
        remaining -= len(block)
    if file.read(1):
        fail("artifact_changed")
    end = os.fstat(file.fileno())
    if (start.st_size, start.st_mtime_ns, start.st_ctime_ns) != (end.st_size, end.st_mtime_ns, end.st_ctime_ns):
        fail("artifact_changed")
    file.seek(0)
    return "sha256:" + hashed.hexdigest()


def worker_identity():
    source = Path(__file__).resolve().parent
    hashed = sha256()
    for name in ("offline_worker.py", "local_decoders.py", "speech.py"):
        body = (source / name).read_bytes()
        hashed.update(name.encode())
        hashed.update(len(body).to_bytes(8, "little"))
        hashed.update(body)
    return "sha256:" + hashed.hexdigest()


def _load_approval(path):
    with _private_file(path, 8192) as file:
        raw = file.read(8193)
    if len(raw) > 8192:
        fail("invalid_worker_approval")
    return _json(raw)


def validate_approval(value):
    if not _closed(value, "schemaVersion purpose expiresAtMs hostNetNamespace modelVersion runtimeVersion torchVersion assets decoderDigest checkpoint license maxMemoryBytes maxDurationMs wallMs"):
        fail("invalid_worker_approval")
    if (
        type(value["schemaVersion"]) is not int or value["schemaVersion"] != 1
        or value["purpose"] != "artist_brief"
        or not _integer(value["expiresAtMs"], 1, 2**53 - 1)
        or type(value["hostNetNamespace"]) is not str or not NAMESPACE.fullmatch(value["hostNetNamespace"])
        or any(type(value[key]) is not str or not LABEL.fullmatch(value[key])
               for key in ("modelVersion", "runtimeVersion"))
        or type(value["torchVersion"]) is not str or not PACKAGE_VERSION.fullmatch(value["torchVersion"])
        or not _digest(value["decoderDigest"])
        or not _integer(value["maxMemoryBytes"], 512 * 2**20, 16 * 2**30)
        or not _integer(value["maxDurationMs"], 100, 60_000)
        or not _integer(value["wallMs"], 1000, 120_000)
    ):
        fail("invalid_worker_approval")
    if (not _closed(value["assets"], "gpt2.tiktoken multilingual.tiktoken mel_filters.npz")
            or any(not _digest(digest) for digest in value["assets"].values())):
        fail("invalid_worker_approval")
    for item in (value["checkpoint"], value["license"]):
        if not _closed(item, "path sha256") or type(item["path"]) is not str or not _digest(item["sha256"]):
            fail("invalid_worker_approval")
    return value


def check_isolation(approval):
    if not sys.platform.startswith("linux") or os.readlink("/proc/self/ns/net") == approval["hostNetNamespace"]:
        fail("offline_worker_required")
    interfaces = Path("/proc/net/dev").read_text().splitlines()[2:]
    if {line.split(":")[0].strip() for line in interfaces} != {"lo"}:
        fail("offline_worker_required")
    memory = resource.getrlimit(resource.RLIMIT_AS)[1]
    cpu = resource.getrlimit(resource.RLIMIT_CPU)[1]
    if not _integer(memory, 1, approval["maxMemoryBytes"]) or not _integer(cpu, 1, (approval["wallMs"] + 999) // 1000):
        fail("worker_limits_required")


def _read_frame(source, approval):
    line = source.readline(MAX_HEADER + 1)
    if len(line) > MAX_HEADER or not line.endswith(b"\n"):
        fail("invalid_worker_request")
    head = _json(line.decode("utf-8"))
    if not _closed(head, "schemaVersion clipHandle language pcmBytes pcmDigest"):
        fail("invalid_worker_request")
    if (
        type(head["schemaVersion"]) is not int or head["schemaVersion"] != 1
        or type(head["clipHandle"]) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{1,96}", head["clipHandle"])
        or (head["language"] is not None and (type(head["language"]) is not str or
            not re.fullmatch(r"[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,3}", head["language"])))
        or not _integer(head["pcmBytes"], 32, min(MAX_PCM, approval["maxDurationMs"] * 32))
        or head["pcmBytes"] % 32 or not _digest(head["pcmDigest"])
    ):
        fail("invalid_worker_request")
    return head


def _prepared_checkpoint(approval, profile):
    # The pre-installed runtime is reviewed separately by the operator. Loading a known local
    # file with weights_only avoids Whisper's named-model download path and unrestricted pickle.
    installed = distribution("openai-whisper")
    if installed.version != approval["runtimeVersion"] or version("torch") != approval["torchVersion"]:
        fail("runtime_version_differs")
    for name, digest in approval["assets"].items():
        path = installed.locate_file(Path("whisper", "assets", name)).resolve(strict=True)
        with path.open("rb") as file:
            if not 1 <= os.fstat(file.fileno()).st_size <= 16 * 1024**2 or _stable_digest(file) != digest:
                fail("runtime_asset_identity_differs")
    with _private_file(approval["license"]["path"], 256 * 1024) as license_file:
        if _stable_digest(license_file) != approval["license"]["sha256"]:
            fail("license_identity_differs")
    with _private_file(approval["checkpoint"]["path"], MAX_WEIGHTS) as weights:
        if _stable_digest(weights) != approval["checkpoint"]["sha256"]:
            fail("weights_identity_differs")
        from torch import load
        from whisper.model import ModelDimensions, Whisper

        start = os.fstat(weights.fileno())
        checkpoint = load(weights, map_location="cpu", weights_only=True)
        end = os.fstat(weights.fileno())
        if (start.st_size, start.st_mtime_ns, start.st_ctime_ns) != (end.st_size, end.st_mtime_ns, end.st_ctime_ns):
            fail("artifact_changed")
    model = Whisper(ModelDimensions(**checkpoint["dims"]))
    model.load_state_dict(checkpoint["model_state_dict"], strict=True)
    model.eval()
    return PythonWhisper(profile, model, lambda: resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024)


def run_worker(
    approval, source, *,
    isolated: Callable = check_isolation,
    prepare: Callable = _prepared_checkpoint,
    clock: Callable[[], int] = now_ms,
):
    """Serve one request. The supervisor must bound blocking I/O, wall time and final teardown."""
    approval = validate_approval(approval)
    start = clock()
    if approval["expiresAtMs"] <= start or approval["decoderDigest"] != worker_identity():
        fail("worker_approval_ended")
    isolated(approval)
    head = _read_frame(source, approval)
    profile = DecoderProfile("whisper-python", approval["modelVersion"], approval["runtimeVersion"],
                             approval["checkpoint"]["sha256"], approval["decoderDigest"])
    deadline = min(approval["expiresAtMs"], start + approval["wallMs"])
    if clock() >= deadline:
        fail("worker_approval_ended")
    pcm = bytearray(head["pcmBytes"])

    def release():
        pcm[:] = bytes(len(pcm))

    try:
        filled = 0
        with memoryview(pcm) as data:
            while filled < len(pcm):
                if clock() >= deadline:
                    fail("deadline")
                count = source.readinto(data[filled:])
                if not count:
                    fail("truncated_audio")
                filled += count
        if "sha256:" + sha256(pcm).hexdigest() != head["pcmDigest"]:
            fail("audio_identity_differs")
        if source.read(1):
            fail("trailing_audio")
        if clock() >= deadline:
            fail("worker_approval_ended")
        decoder = prepare(approval, profile)
        if decoder.profile != profile or clock() >= deadline:
            fail("worker_approval_ended")
        request = Request(head["clipHandle"], "artist_brief", head["language"],
                          approval["maxDurationMs"], approval["maxMemoryBytes"], deadline)
        with memoryview(pcm) as data:
            draft = transcribe_verified(
                request, lambda *_: ClipGrant(len(pcm) // 32, True, release, data), decoder,
                lambda _, actual_profile: actual_profile == profile and clock() < deadline,
                clock, lambda: False,
            )
        return {
            "schemaVersion": 1,
            "clipHandle": head["clipHandle"],
            "pcmDigest": head["pcmDigest"],
            "checkpointDigest": profile.weights_digest,
            "decoderDigest": profile.decoder_digest,
            "elapsedMs": clock() - start,
            "peakMemoryBytes": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024,
            "result": transcript_payload(draft),
        }
    finally:
        release()


def main():
    if sys.argv[1:] == ["--identity"]:
        print(json.dumps({"decoderDigest": worker_identity()}))
        return 0
    if len(sys.argv) != 2:
        return 2
    try:
        approval = _load_approval(sys.argv[1])
        result = run_worker(approval, sys.stdin.buffer)
        if now_ms() >= approval["expiresAtMs"]:
            fail("worker_approval_ended")
        payload = json.dumps(result, allow_nan=False, ensure_ascii=False)
        if len(payload.encode("utf-8")) > 262_144:
            fail("transcript_limit")
    except SpeechError as error:
        print(json.dumps({"error": str(error)}))
        return 1
    except Exception:
        print(json.dumps({"error": "speech_worker_failed"}))
        return 1
    print(payload)
    return 0


if __name__ == "__main__":
    sys.exit(main())
