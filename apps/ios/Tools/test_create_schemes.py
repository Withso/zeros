import plistlib
import re
import unittest
from pathlib import Path


class CreateSchemesTests(unittest.TestCase):
    def test_registered_schemes(self):
        app = Path(__file__).resolve().parents[1]
        types = plistlib.loads((app / "AppInfo.plist").read_bytes())["CFBundleURLTypes"]
        schemes = [scheme for entry in types for scheme in entry["CFBundleURLSchemes"]]
        self.assertCountEqual(schemes, ["$(PRODUCT_BUNDLE_IDENTIFIER)", "$(ZEROS_CREATE_SCHEME)"])
        spec = (app / "project.yml").read_text()
        for channel, scheme in [("Alpha", "zeros-alpha"), ("Production", "zeros")]:
            settings = re.search(rf"^        {channel}:\n((?:          .*\n)+)", spec, re.M)
            self.assertIsNotNone(settings)
            self.assertIn(f"ZEROS_CREATE_SCHEME: {scheme}", [line.strip() for line in settings[1].splitlines()])
