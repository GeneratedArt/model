from dataclasses import replace
from hashlib import sha256
from pathlib import Path
import tempfile
import unittest

from preflight import FileIdentity, FixtureBroker, Launch, TrustDenied, measure


class BrokerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.model = self.root / "fixture.json"
        self.model.write_bytes(b"synthetic model")
        tokenizer = self.root / "tokenizer.json"
        tokenizer.write_bytes(b"synthetic tokenizer")
        self.artifact = FileIdentity(self.model.name, sha256(self.model.read_bytes()).hexdigest())
        self.tokenizer = FileIdentity(tokenizer.name, sha256(tokenizer.read_bytes()).hexdigest())
        self.launch = Launch(10, "generation-1", "pipe-1", "adapter-1", "config-1", True)
        self.now = 0
        self.broker = FixtureBroker(
            self.root, self.artifact, self.tokenizer, lambda: self.launch, lambda: self.now
        )

    def test_forgery_cross_request_and_replay(self):
        receipt = self.broker.issue("wanted")
        with self.assertRaisesRegex(TrustDenied, "unknown_receipt"):
            self.broker.consume("wanted", replace(receipt))
        with self.assertRaisesRegex(TrustDenied, "unknown_receipt"):
            self.broker.consume("other", receipt)
        self.broker.consume("wanted", receipt)
        with self.assertRaisesRegex(TrustDenied, "unknown_receipt"):
            self.broker.consume("wanted", receipt)

    def test_configuration_or_restart_invalidates_evidence(self):
        for field in ("generation", "channel_id", "adapter_digest", "config_digest"):
            with self.subTest(field):
                receipt = self.broker.issue("wanted")
                self.launch = replace(self.launch, **{field: "changed"})
                with self.assertRaisesRegex(TrustDenied, "launch_changed"):
                    self.broker.consume("wanted", receipt)

    def test_unverified_launch_and_expiry(self):
        receipt = self.broker.issue("wanted")
        self.now = 1
        with self.assertRaisesRegex(TrustDenied, "expired_receipt"):
            self.broker.consume("wanted", receipt)
        self.launch = replace(self.launch, offline_enforced=False)
        with self.assertRaisesRegex(TrustDenied, "unverified_launch"):
            self.broker.issue("remote-relay")

    def test_changed_artifact_refuses_dispatch(self):
        receipt = self.broker.issue("wanted")
        self.model.write_bytes(b"substitution")
        with self.assertRaisesRegex(TrustDenied, "artifact_changed"):
            self.broker.consume("wanted", receipt)

    def test_refuses_symlink_and_parent_path(self):
        (self.root / "link").symlink_to(self.model)
        with self.assertRaisesRegex(TrustDenied, "artifact_unavailable"):
            measure(self.root, replace(self.artifact, name="link"))
        with self.assertRaisesRegex(TrustDenied, "unexpected_path"):
            measure(self.root, replace(self.artifact, name="../fixture.json"))
