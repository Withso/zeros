#!/usr/bin/env python3
"""Generate the Icon Composer app icons for Zeros (Production) and Zeros Alpha.

Run from the repository root: python3 apps/ios/Tools/app-icons.py [--check]

Both channels share the Mac's graphite tile and Zeros mark; only the mark's
colour changes. The mark is the brand mark in apps/marketing/public/zeros-logo.svg.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
APP = ROOT / "apps/ios/App"
LOGO = ROOT / "apps/marketing/public/zeros-logo.svg"

CANVAS = 1024
# Height of the mark as a share of the canvas. The Mac icon draws it at 68% of
# its tile; iOS masks the full canvas, so it sits slightly smaller here.
MARK_HEIGHT = 0.6
TILE = ("#2E2E2E", "#1A1A1A")
TILE_DARK = ("#161616", "#0A0A0A")
CHANNELS = {
    "AppIcon": ("#FFFFFF", "#E8E8E8"),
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


def mark_svg(start, end):
    paths = re.findall(r'<path d="([^"]+)"', LOGO.read_text())
    if len(paths) != 4:
        sys.exit(f"error: expected the four shapes of the Zeros mark in {LOGO}")
    # Bounds of the four shapes in the logo's 128-unit view box.
    x0, y0, x1, y1 = 20.0, 10.0, 107.797, 118.0
    scale = CANVAS * MARK_HEIGHT / (y1 - y0)
    tx = CANVAS / 2 - (x0 + x1) / 2 * scale
    ty = CANVAS / 2 - (y0 + y1) / 2 * scale
    body = "".join(f'<path d="{d}"/>' for d in paths)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{CANVAS}" height="{CANVAS}" viewBox="0 0 {CANVAS} {CANVAS}">\n'
        f'<defs><linearGradient id="z" gradientUnits="userSpaceOnUse" x1="{x0}" y1="{y0}" x2="{x1}" y2="{y1}">'
        f'<stop offset="0" stop-color="{start}"/><stop offset="1" stop-color="{end}"/></linearGradient></defs>\n'
        f'<g transform="translate({tx:.3f} {ty:.3f}) scale({scale:.5f})" fill="url(#z)">{body}</g>\n'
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
                "layers": [{"glass": True, "image-name": "mark.svg", "name": "mark"}],
                "shadow": {"kind": "neutral", "opacity": 0.5},
                "translucency": {"enabled": True, "value": 0.5},
            }
        ],
        "supported-platforms": {"squares": "shared"},
    }


def outputs():
    for name, (start, end) in CHANNELS.items():
        icon = APP / f"{name}.icon"
        yield icon / "icon.json", json.dumps(manifest(), indent=2, sort_keys=True) + "\n"
        yield icon / "Assets/mark.svg", mark_svg(start, end)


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
