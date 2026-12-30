import unittest

from bench import classify, workload


class BenchCases(unittest.TestCase):
    def test_horizontal_and_vertical_landmarks(self):
        image = workload(32, 24, 1)
        self.assertEqual(len(image), 32*24)
        self.assertEqual(image[0], (17+2*17+48)//4)
        self.assertNotEqual(image, workload(32, 24, 2))
        self.assertEqual(workload(64, 48, 2), workload(64, 48, 2))

    def test_unknown_profile_and_software_cannot_be_qualified(self):
        with self.assertRaisesRegex(ValueError, "unapproved"):
            workload(2048, 24, 1)
        self.assertEqual(classify(observed=True, adapter="SwiftShader Device", fallback=False, qualified=True), "observed-software")
        self.assertEqual(classify(observed=True, adapter=None, fallback=False, qualified=False), "observed-unknown-adapter")
        self.assertEqual(classify(observed=False, adapter="Matrix", fallback=False, qualified=True), "unavailable")


if __name__=="__main__":
    unittest.main(verbosity=2)
