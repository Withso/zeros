"""Run with: python3 -m unittest discover -s Tools -p 'test_*.py'"""
import importlib.util
import os
from pathlib import Path
import re
import tempfile
import time
import unittest

spec = importlib.util.spec_from_file_location("privacy_manifest", Path(__file__).with_name("privacy-manifest.py"))
manifest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(manifest)
USER_DEFAULTS = manifest.CATEGORIES["NSPrivacyAccessedAPICategoryUserDefaults"]


def uses_user_defaults(source):
    return re.search(USER_DEFAULTS, manifest.code(source)) is not None


class CodeTests(unittest.TestCase):
    def test_a_direct_call_counts(self):
        self.assertTrue(uses_user_defaults('let on = UserDefaults.standard.bool(forKey: "flag")'))

    def test_a_call_inside_an_interpolation_counts(self):
        self.assertTrue(uses_user_defaults('let text = "flag \\(UserDefaults.standard.bool(forKey: "flag"))"'))
        self.assertTrue(uses_user_defaults('let text = #"flag \\#(UserDefaults.standard.bool(forKey: k))"#'))
        self.assertTrue(uses_user_defaults('let text = """\nflag \\((UserDefaults.standard.bool(forKey: k)))\n"""'))

    def test_prose_does_not_count(self):
        self.assertFalse(uses_user_defaults('// UserDefaults would be simpler'))
        self.assertFalse(uses_user_defaults('/* UserDefaults /* nested */ still a comment */ let a = 1'))
        self.assertFalse(uses_user_defaults('let a = "UserDefaults \\" quoted"'))
        self.assertFalse(uses_user_defaults('let a = #"UserDefaults "inner" \\(not code)"#'))
        self.assertFalse(uses_user_defaults('let a = """\nUserDefaults "quoted"\n"""'))
        self.assertFalse(uses_user_defaults('let a = "\\(b) UserDefaults"'))

    def test_code_after_a_string_still_counts(self):
        self.assertTrue(uses_user_defaults('let a = "x"; UserDefaults.standard.set(1, forKey: "k")'))

    def test_line_comments_holding_block_openers_stay_linear(self):
        source = "// /*\n" * 20000 + "UserDefaults.standard"
        start = time.monotonic()
        self.assertTrue(uses_user_defaults(source))
        self.assertLess(time.monotonic() - start, 2)


class ReadManifestTests(unittest.TestCase):
    def test_reads_a_regular_file_and_refuses_links_and_folders(self):
        with tempfile.TemporaryDirectory() as folder:
            real = Path(folder) / "PrivacyInfo.xcprivacy"
            real.write_bytes(b"plist")
            link = Path(folder) / "link.xcprivacy"
            os.symlink(real, link)
            self.assertEqual(manifest.read_manifest(real), b"plist")
            self.assertIsNone(manifest.read_manifest(link))
            self.assertIsNone(manifest.read_manifest(Path(folder)))
            self.assertIsNone(manifest.read_manifest(Path(folder) / "missing"))


if __name__ == "__main__":
    unittest.main()
