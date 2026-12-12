#!/usr/bin/env python3
"""Check that each built channel carries only its own app icon.

Usage: python3 Tools/check-app-icons.py <Alpha Zeros.app> <Production Zeros.app>
"""
import json
import plistlib
import subprocess
import sys
from pathlib import Path

ICONS = {"build.zeros.ios.alpha": "AppIconAlpha", "build.zeros.ios": "AppIcon"}


def check(app: Path) -> None:
    with (app / "Info.plist").open("rb") as file:
        info = plistlib.load(file)
    bundle = info.get("CFBundleIdentifier")
    expected = ICONS.get(bundle)
    if expected is None:
        sys.exit(f"error: {app} has unexpected bundle ID {bundle!r}")
    primary = info.get("CFBundleIcons", {}).get("CFBundlePrimaryIcon", {}).get("CFBundleIconName")
    if primary != expected:
        sys.exit(f"error: {bundle} primary icon is {primary!r}, expected {expected!r}")
    catalog = json.loads(subprocess.run(
        ["xcrun", "--sdk", "iphoneos", "assetutil", "--info", str(app / "Assets.car")],
        check=True, capture_output=True, text=True).stdout)
    entries = [entry for entry in catalog if isinstance(entry, dict)]
    names = {entry.get("Name") for entry in entries}
    # App Store Connect rejects a 1024 px icon that has an alpha channel. A neutral
    # icon such as Production's white-on-graphite compiles to a grey rendition.
    if not any(entry.get("Name") == expected and entry.get("AssetType") == "Icon Image"
               and "Appearance" not in entry and entry.get("Opaque") and entry.get("PixelWidth") == entry.get("PixelHeight") == 1024
               for entry in entries):
        sys.exit(f"error: {bundle} Assets.car has no opaque 1024 px {expected} image")
    others = set(ICONS.values()) - {expected}
    if names & others:
        sys.exit(f"error: {bundle} also ships {sorted(names & others)}")
    print(f"{bundle}: {expected}")


if len(sys.argv) < 2:
    sys.exit(__doc__)
for path in sys.argv[1:]:
    check(Path(path))
