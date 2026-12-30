from pathlib import Path
import json
import unittest

from frames import FrameError, decode

VECTORS = json.loads((Path(__file__).parent / "fixtures" / "frames.json").read_text(encoding="utf-8"))


class Vectors(unittest.TestCase):
    def test_vectors(self):
        self.assertTrue(VECTORS)
        for vector in VECTORS:
            with self.subTest(vector["name"]):
                wire = vector["wire"].replace("<oversize>", "a" * 65_536).encode()
                if vector["valid"]:
                    self.assertIsInstance(decode(wire), dict)
                else:
                    with self.assertRaises(FrameError):
                        decode(wire)
