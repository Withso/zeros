import plistlib
import re
import unittest
from pathlib import Path


class DeviceKeychainTests(unittest.TestCase):
    def test_private_unsigned_simulator_group(self):
        app = Path(__file__).resolve().parents[1]
        spec = (app / "project.yml").read_text()
        self.assertIn("    CODE_SIGNING_ALLOWED: NO", spec)
        debug = re.search(r"^        Debug-Alpha:\n((?:          .*\n)+)", spec, re.M)
        self.assertIsNotNone(debug)
        settings = debug[1]
        self.assertIn('"OTHER_LDFLAGS[sdk=iphonesimulator*]": "$(inherited) $(ZEROS_DEVICE_GROUP_$(CODE_SIGNING_ALLOWED))"', settings)
        self.assertIn('"ENABLE_DEBUG_DYLIB[sdk=iphonesimulator*]": NO', settings)
        self.assertIn('ZEROS_DEVICE_GROUP_NO: -Wl,-sectcreate,__TEXT,__entitlements,', settings)
        self.assertEqual(spec.count("Simulator.entitlements"), 1)
        self.assertIn("Simulator.entitlements", settings)
        bundle = re.search(r"^          PRODUCT_BUNDLE_IDENTIFIER: (.+)$", spec, re.M)[1]
        self.assertEqual(plistlib.loads((app / "Simulator.entitlements").read_bytes()), {
            "application-identifier": bundle,
            "keychain-access-groups": [bundle],
        })
        share = plistlib.loads((app / "ShareExtension/ZerosShare.entitlements").read_bytes())
        self.assertNotIn(bundle, share.get("keychain-access-groups", []))
