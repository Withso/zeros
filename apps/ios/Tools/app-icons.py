#!/usr/bin/env python3
"""Generate the Icon Composer app icons for Zeros (Production) and Zeros Alpha, and the launch screen's mark.

Run from the repository root: python3 apps/ios/Tools/app-icons.py [--check]

Both channels share the Mac's graphite tile and Zeros mark; only the mark's
colour changes, and inside the app it is white on both. The mark is MARK_PATH in
apps/web/lib/page.ts, the one the sign-in page shows.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
APP = ROOT / "apps/ios/App"
PAGE = ROOT / "apps/web/lib/page.ts"

CANVAS = 1024
# The mark's share of the tile, and the tiles of its square.
MARK_SHARE = 0.5
MARK_TILES = 4
# The mark in the app, in points: the start animation takes over from the launch screen's.
MARK_SIDE = 96
TILE = ("#2E2E2E", "#1A1A1A")
TILE_DARK = ("#161616", "#0A0A0A")
WHITE = ("#FFFFFF", "#E8E8E8")
CHANNELS = {
    "AppIcon": WHITE,
    "AppIconAlpha": ("#FCD6B7", "#FAB490"),
}


def color(hex_):
    r, g, b = (int(hex_[i:i + 2], 16) / 255 for i in (1, 3, 5))
    return f"srgb:{r:.5f},{g:.5f},{b:.5f},1.00000"


def gradient(top, bottom):
    return {
        "linear-gradient": [color(top), color(bottom)],
        "orientation": {"start": {"x": 0.5, "y": 0}, "stop": {"x": 0.5, "y": 1}},
    }


def mark_svg(start, end, canvas, share):
    path = re.search(r'const MARK_PATH = "([^"]+)"', PAGE.read_text())
    if not path:
        sys.exit(f"error: no MARK_PATH in {PAGE}")
    scale = canvas * share / MARK_TILES
    edge = canvas * (1 - share) / 2
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{canvas}" height="{canvas}" viewBox="0 0 {canvas} {canvas}">\n'
        f'<defs><linearGradient id="z" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="{MARK_TILES}" y2="{MARK_TILES}">'
        f'<stop offset="0" stop-color="{start}"/><stop offset="1" stop-color="{end}"/></linearGradient></defs>\n'
        f'<path transform="translate({edge:g} {edge:g}) scale({scale:g})" fill="url(#z)" d="{path[1]}"/>\n'
        "</svg>\n"
    )


def manifest():
    return {
        "fill-specializations": [
            {"value": gradient(*TILE)},
            {"appearance": "dark", "value": gradient(*TILE_DARK)},
        ],
        "groups": [
            {
                # Flat, as on the board: iOS lets glass get see-through towards the bottom, which darkens the mark there.
                "layers": [{"glass": False, "image-name": "mark.svg", "name": "mark"}],
                "shadow": {"kind": "neutral", "opacity": 0.5},
                "translucency": {"enabled": False, "value": 0.5},
            }
        ],
        "supported-platforms": {"squares": "shared"},
    }


def outputs():
    for name, (start, end) in CHANNELS.items():
        icon = APP / f"{name}.icon"
        yield icon / "icon.json", json.dumps(manifest(), indent=2, sort_keys=True) + "\n"
        yield icon / "Assets/mark.svg", mark_svg(start, end, CANVAS, MARK_SHARE)
    launch = APP / "Assets.xcassets/start-mark.imageset"
    yield launch / "Contents.json", json.dumps({
        "images": [{"filename": "start-mark.svg", "idiom": "universal"}],
        "info": {"author": "xcode", "version": 1},
    }, indent=2) + "\n"
    yield launch / "start-mark.svg", mark_svg(*WHITE, MARK_SIDE, 1)


check = "--check" in sys.argv[1:]
stale = []
for path, text in outputs():
    if check:
        if not path.exists() or path.read_text() != text:
            stale.append(str(path.relative_to(ROOT)))
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
if stale:
    sys.exit("error: app icons are stale; run python3 apps/ios/Tools/app-icons.py\n" + "\n".join(stale))
