"""Injected offline adapter for original synthetic data. It runs no model engine."""

from collections.abc import Callable, Iterator
from dataclasses import dataclass
from hashlib import sha256
import json
import os
import stat
from pathlib import Path
from typing import Literal

ErrorCode = Literal["artifact_mismatch", "unavailable", "context_overflow", "deadline", "cancelled", "worker_failure"]


class FixtureError(Exception):
    def __init__(self, code: ErrorCode):
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Chunk:
    sequence: int
    text: str


@dataclass(frozen=True)
class Result:
    finish: Literal["stop", "length"]
    input_tokens: int
    output_tokens: int
    first_token_ms: int | None
    elapsed_ms: int
    evidence_class: Literal["synthetic", "observed"] = "synthetic"


@dataclass(frozen=True)
class FixtureAdapter:
    tokens: tuple[str, ...]
    max_context: int
    max_output_tokens: int

    def generate(
        self,
        messages: tuple[str, ...],
        max_output: int,
        context_limit: int,
        deadline: float,
        now: Callable[[], float],
        cancelled: Callable[[], bool],
    ) -> Iterator[Chunk | Result]:
        started = now()

        def check() -> None:
            if cancelled():
                raise FixtureError("cancelled")
            if now() >= deadline:
                raise FixtureError("deadline")

        check()
        count = sum(len(message.split()) for message in messages)
        if (
            max_output < 1
            or max_output > self.max_output_tokens
            or count + max_output > min(context_limit, self.max_context)
        ):
            raise FixtureError("context_overflow")
        first = now()
        output = self.tokens[:max_output]
        for sequence, token in enumerate(output):
            check()
            yield Chunk(sequence, token)
        check()
        yield Result(
            finish="stop" if len(output) == len(self.tokens) else "length",
            input_tokens=count,
            output_tokens=len(output),
            first_token_ms=int((first - started) * 1000),
            elapsed_ms=int((now() - started) * 1000),
        )


def read_fixture(root: Path, name: str, limit: int = 8192) -> bytes:
    """Read only a regular file beneath the fixed fixture directory."""
    parent = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    finally:
        os.close(parent)
    with os.fdopen(handle, "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > limit:
            raise FixtureError("artifact_mismatch")
        data = stream.read(limit + 1)
        after = os.fstat(stream.fileno())
        if len(data) != before.st_size or (before.st_mtime_ns, before.st_ctime_ns) != (
            after.st_mtime_ns, after.st_ctime_ns
        ):
            raise FixtureError("artifact_mismatch")
        return data


def load_fixture(
    root: Path, artifact_digest: str, tokenizer_digest: str, task: str | None = None
) -> FixtureAdapter:
    """Load bounded fixture bytes from an operator-injected directory, checking bytes read."""
    try:
        name = "model.json" if task is None else "studio-model.json"
        model = read_fixture(root, name)
        tokenizer = read_fixture(root, "tokenizer.json")
        if (
            max(len(model), len(tokenizer)) > 8192
            or sha256(model).hexdigest() != artifact_digest
            or sha256(tokenizer).hexdigest() != tokenizer_digest
        ):
            raise FixtureError("artifact_mismatch")
        data = json.loads(model)
        field = "tokens" if task is None else task
        keys = {"tokens"} if task is None else {"source-symbol", "palette"}
        tokens = data.get(field) if type(data) is dict and data.keys() == keys else None
        if (
            type(tokens) is not list
            or not 1 <= len(tokens) <= 16
            or any(type(token) is not str or not 1 <= len(token) <= 128 for token in tokens)
            or json.loads(tokenizer) != {"kind": "synthetic_whitespace", "version": 1}
        ):
            raise FixtureError("artifact_mismatch")
    except (OSError, ValueError, RecursionError):
        raise FixtureError("artifact_mismatch") from None
    return FixtureAdapter(tuple(tokens), max_context=128, max_output_tokens=16)
