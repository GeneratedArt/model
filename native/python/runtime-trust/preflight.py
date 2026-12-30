"""Fixture-only trust gate. Snapshots must come from the supervisor, never the worker."""

from collections.abc import Callable
from dataclasses import dataclass
from hashlib import sha256
import os
from pathlib import Path
import stat


class TrustDenied(Exception):
    """Stable reason only. No path, request content or identity is included."""


@dataclass(frozen=True)
class FileIdentity:
    name: str
    digest: str


@dataclass(frozen=True)
class Launch:
    process_id: int
    generation: str
    channel_id: str
    adapter_digest: str
    config_digest: str
    offline_enforced: bool


@dataclass(frozen=True)
class Receipt:
    request_id: str
    launch: Launch
    artifact: FileIdentity
    tokenizer: FileIdentity
    expires_at: float


def measure(directory: Path, identity: FileIdentity) -> str:
    """Open one allowlisted basename without following links and hash bytes from its fd."""
    name = identity.name
    if not name or Path(name).name != name or name in {".", ".."}:
        raise TrustDenied("unexpected_path")
    try:
        # The parent directory is selected by the operator. Refuse a link at the root and file.
        root = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root)
        finally:
            os.close(root)
        with os.fdopen(fd, "rb") as file:
            before = os.fstat(file.fileno())
            if not stat.S_ISREG(before.st_mode):
                raise TrustDenied("unexpected_file")
            digest = sha256()
            for chunk in iter(lambda: file.read(65536), b""):
                digest.update(chunk)
            after = os.fstat(file.fileno())
            if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
                after.st_size, after.st_mtime_ns, after.st_ctime_ns
            ):
                raise TrustDenied("artifact_changed")
    except (OSError, ValueError, AttributeError, NotImplementedError):
        raise TrustDenied("artifact_unavailable") from None
    measured = digest.hexdigest()
    if measured != identity.digest:
        raise TrustDenied("artifact_changed")
    return measured


class FixtureBroker:
    """One outstanding one-use capability per synthetic request ID."""

    def __init__(
        self,
        directory: Path,
        artifact: FileIdentity,
        tokenizer: FileIdentity,
        inspect: Callable[[], Launch | None],
        clock: Callable[[], float],
    ) -> None:
        self._directory = directory
        self._artifact = artifact
        self._tokenizer = tokenizer
        self._inspect = inspect
        self._clock = clock
        self._pending: dict[str, Receipt] = {}

    def _checked_launch(self) -> Launch:
        launch = self._inspect()
        if launch is None or launch.process_id <= 0 or launch.offline_enforced is not True:
            raise TrustDenied("unverified_launch")
        measure(self._directory, self._artifact)
        measure(self._directory, self._tokenizer)
        return launch

    def issue(self, request_id: str) -> Receipt:
        if request_id in self._pending:
            raise TrustDenied("duplicate_request")
        receipt = Receipt(
            request_id, self._checked_launch(), self._artifact, self._tokenizer, self._clock() + 1
        )
        self._pending[request_id] = receipt
        return receipt

    def consume(self, request_id: str, receipt: Receipt) -> None:
        if self._pending.get(request_id) is not receipt:
            raise TrustDenied("unknown_receipt")
        del self._pending[request_id]
        if self._clock() >= receipt.expires_at:
            raise TrustDenied("expired_receipt")
        if self._checked_launch() != receipt.launch:
            raise TrustDenied("launch_changed")

    def revoke(self, receipt: Receipt) -> None:
        if self._pending.get(receipt.request_id) is receipt:
            del self._pending[receipt.request_id]
