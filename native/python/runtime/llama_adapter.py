"""Single-use CPU GGUF adapter for an explicitly approved local llama-cpp-python install."""

import codecs
from dataclasses import replace
import errno
import hashlib
from importlib.metadata import distribution
from importlib.util import find_spec
from itertools import islice
import json
import os
import socket
from pathlib import Path
import stat

from fixture_adapter import Chunk, FixtureError, Result

BLOCK = 1024 * 1024
MAX_MODEL = 8 * 1024**3


def fingerprint(fd, max_size):
    before = os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or not 0 <= before.st_size <= max_size:
        raise FixtureError("artifact_mismatch")
    digest = hashlib.sha256()
    remaining = before.st_size
    while remaining:
        block = os.read(fd, min(BLOCK, remaining))
        if not block:
            raise FixtureError("artifact_mismatch")
        digest.update(block)
        remaining -= len(block)
    unchanged(fd, before)
    os.lseek(fd, 0, os.SEEK_SET)
    return digest.hexdigest(), before


def unchanged(fd, before):
    after = os.fstat(fd)
    if (after.st_size, after.st_mtime_ns, after.st_ctime_ns) != (
        before.st_size, before.st_mtime_ns, before.st_ctime_ns
    ):
        raise FixtureError("artifact_mismatch")


def open_regular(path):
    if not Path(path).is_absolute():
        raise FixtureError("artifact_mismatch")
    return os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)


def package_identity():
    """Fingerprint installed Python and native package files. System libraries belong to the approved host."""
    package = distribution("llama-cpp-python")
    root = Path(package.locate_file("llama_cpp")).resolve(strict=True)
    records = []
    remaining = 512 * BLOCK
    spec = find_spec("llama_cpp")
    if spec is None or spec.origin is None or Path(spec.origin).resolve().parent != root:
        raise FixtureError("artifact_mismatch")
    files = list(islice(root.rglob("*"), 4097))
    if len(files) > 4096:
        raise FixtureError("artifact_mismatch")
    for location in sorted(files):
        if location.is_symlink():
            raise FixtureError("artifact_mismatch")
        if location.is_dir():
            continue
        if not remaining or len(records) >= 4096:
            raise FixtureError("artifact_mismatch")
        fd = open_regular(location)
        try:
            digest, facts = fingerprint(fd, remaining)
        finally:
            os.close(fd)
        remaining -= facts.st_size
        records.append([location.relative_to(root).as_posix(), digest])
    if not records:
        raise FixtureError("unavailable")
    payload = json.dumps(records, ensure_ascii=True, separators=(",", ":")).encode()
    return package.version, hashlib.sha256(payload).hexdigest()


def generate(engine, prompt, context, limit, now, check):
    """Drive the engine's tokenizer and token stream, including split UTF-8 characters."""
    started = now()
    prefix = engine.tokenize(prompt.encode(), add_bos=True, special=False)
    if len(prefix) + limit > context:
        raise FixtureError("context_overflow")
    check()
    sequence = count = 0
    first = None
    utf8 = codecs.getincrementaldecoder("utf-8")(errors="replace")
    finish = "length"
    history = list(prefix)
    for token in engine.generate(prefix, temp=0.0, reset=True):
        check()
        if token == engine.token_eos():
            finish = "stop"
            break
        count += 1
        if first is None:
            first = int((now() - started) * 1000)
        piece = utf8.decode(engine.detokenize([token], prev_tokens=history), final=count == limit)
        history.append(token)
        if piece:
            yield Chunk(sequence, piece)
            sequence += 1
        if count == limit:
            break
    else:
        finish = "stop"
    tail = utf8.decode(b"", final=True)
    if tail:
        yield Chunk(sequence, tail)
    check()
    yield Result(finish, len(prefix), count, first, int((now() - started) * 1000))


def require_namespace(host_namespace):
    # Check before looking up or importing the optional runtime.
    if os.readlink("/proc/self/ns/net") == host_namespace:
        raise FixtureError("unavailable")
    for open_socket in (socket.socket, socket.socketpair):
        try:
            opened = open_socket()
        except OSError as error:
            if error.errno == errno.EPERM:
                continue
            raise FixtureError("unavailable") from None
        for handle in opened if isinstance(opened, tuple) else (opened,):
            handle.close()
        raise FixtureError("unavailable")


def verified_model(path, expected, runtime):
    """Return the same open descriptor that inference will hand to llama.cpp."""
    try:
        version = package_identity()
    except ImportError:
        raise FixtureError("unavailable") from None
    if version != runtime:
        raise FixtureError("artifact_mismatch")
    fd = open_regular(path)
    try:
        if os.read(fd, 4) != b"GGUF":
            raise FixtureError("artifact_mismatch")
        os.lseek(fd, 0, os.SEEK_SET)
        actual, facts = fingerprint(fd, MAX_MODEL)
        if actual != expected:
            raise FixtureError("artifact_mismatch")
        return fd, facts
    except BaseException:
        os.close(fd)
        raise


def inspect_artifact(path, expected, host_namespace, runtime):
    """Non-inference preflight in the same supervisor profile."""
    require_namespace(host_namespace)
    fd, facts = verified_model(path, expected, runtime)
    os.close(fd)
    return facts.st_size


def launch(path, expected, host_namespace, runtime, call, now, cancelled):
    require_namespace(host_namespace)
    started = now()
    deadline = started + call["deadline_ms"] / 1000

    def check():
        if cancelled():
            raise FixtureError("cancelled")
        if now() >= deadline:
            raise FixtureError("deadline")

    check()
    fd, facts = verified_model(path, expected, runtime)
    try:
        check()
        from llama_cpp import Llama

        model = Llama(model_path=f"/proc/self/fd/{fd}", n_ctx=call["context_limit"],
                      n_threads=2, n_threads_batch=2, n_gpu_layers=0, use_mmap=False,
                      seed=0, verbose=False)
        loaded_ms = int((now() - started) * 1000)
        try:
            for event in generate(model, call["messages"][0]["content"], call["context_limit"],
                                  call["max_output_tokens"], now, check):
                if isinstance(event, Result):
                    unchanged(fd, facts)
                    first = None if event.first_token_ms is None else loaded_ms + event.first_token_ms
                    yield replace(event, evidence_class="observed", first_token_ms=first,
                                  elapsed_ms=int((now() - started) * 1000))
                else:
                    yield event
        finally:
            model.close()
    finally:
        os.close(fd)
