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
