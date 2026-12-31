import unittest

from lead_time import mean_lead_time


class MeanLeadTimeTest(unittest.TestCase):
    def test_measured_and_missing_durations(self):
        cases = [
            ([0, None, 4], 2.0),
            ([0, 0], 0.0),
            ([None], None),
            ([], None),
            ([2, None, 4], 3.0),
            ([0.5, None, 0, 1], 0.5),
        ]
        for durations, expected in cases:
            with self.subTest(durations=durations):
                self.assertEqual(mean_lead_time(durations), expected)


if __name__ == "__main__":
    unittest.main()
