import unittest

from scoring import Case, score


class ScoringTests(unittest.TestCase):
    def test_counts_critical_negation_separately_and_does_not_score_silence_as_words(self):
        rows = score((
            Case("en", "Use no red.", "Use red.", ("no red",)),
            Case("en", "", "Use red."),
            Case("es", "", ""),
            Case("ja", "青い", "赤い"),
        ), character_languages=frozenset({"ja"}))
        self.assertEqual(rows["en"]["error_rate"], 1 / 3)
        self.assertEqual(rows["en"]["critical_errors"], 1)
        self.assertEqual(rows["en"]["false_speech"], 1)
        self.assertIsNone(rows["es"]["error_rate"])
        self.assertEqual(rows["ja"]["error_rate"], 1 / 2)
        self.assertNotIn("Use red", str(rows))

    def test_partial_measurements_keep_unavailable_values_unknown(self):
        rows = score((Case("fr", "trois", "trois", duration_ms=500, decoding_ms=250, peak_memory_bytes=2048),
                      Case("fr", "sans rouge", "sans rouge", correction_ms=30),
                      Case("en", "silent", "silent")))
        fr = rows["fr"]
        self.assertEqual(fr["real_time_factor"], 0.5)
        self.assertEqual(fr["mean_correction_ms"], 30)
        self.assertEqual(fr["peak_memory_bytes"], 2048)
        self.assertEqual(fr["measured_cases"], {"decoding": 1, "correction": 1, "memory": 1})
        self.assertIsNone(rows["en"]["real_time_factor"])
