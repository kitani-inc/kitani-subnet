import runpy
import unittest
from pathlib import Path

check = runpy.run_path(str(Path(__file__).with_name("security-check.py")))["check"]


class SecurityTest(unittest.TestCase):
    def test_clean_and_affected(self):
        p = [('npm', 'example', '1.0.0')]
        self.assertEqual(check(p, lambda _: {'results':[{}]}), 0)
        self.assertEqual(check(p, lambda _: {'results':[{'vulns':[{'id':'TEST'}]}]}), 1)

    def test_incomplete_fails_closed(self):
        for rows in ([], [{'error':'offline'}], [{'next_page_token':'more'}], [None]):
            with self.assertRaises(ValueError):
                check([('npm', 'example', '1.0.0')], lambda _: {'results':rows})


if __name__ == '__main__':
    unittest.main()
