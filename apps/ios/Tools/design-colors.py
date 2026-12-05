"""Generate adaptive sRGB assets from the repository token definitions."""
import argparse
import colorsys
import json
from pathlib import Path

IOS = Path(__file__).resolve().parents[1]
SOURCE = IOS.parents[1] / "styles/tokens"
CATALOG = IOS / "App/Assets.xcassets/DesignColors"
INFO = {"author": "xcode", "version": 1}


def tokens(theme):
    return json.loads((SOURCE / f"{theme}.tokens.json").read_text())["tokens"]


def components(theme, key):
    value = theme[key]["$value"]
    while isinstance(value, str):
        value = theme[value.removeprefix("{tokens.").removesuffix("}")]["$value"]
    assert value["colorSpace"] == "hsl", key
    h, s, l = value["components"]
    return colorsys.hls_to_rgb(h / 360, l / 100, s / 100)


def color(theme, key):
    rgba = dict(zip(("red", "green", "blue"), [f"{c:.6f}" for c in components(theme, key)]))
    return {"idiom": "universal", "color": {"color-space": "srgb", "components": {**rgba, "alpha": "1.000000"}}}


def luminance(rgb):
    return sum(w * (v / 12.92 if v <= .04045 else ((v + .055) / 1.055) ** 2.4)
               for w, v in zip((.2126, .7152, .0722), rgb))


def generate(check):
    dark = tokens("base")
    light = {**dark, **tokens("light")}
    families = ["green", "red", "orange", "violet", "yellow"]
    names = {f"{group}{i + 1}" for group, count in [("fg", 3), ("bg", 5), ("border", 4)] for i in range(count)}
    names.update(key for key in dark if key.startswith("accent"))
    names.update(f"{f}-{role}" for f in families for role in ("text", "bg", "on-bg") if f"{f}-{role}" in dark)
    names.update(["diff-addition", "diff-deletion"])
    output = {"Contents.json": {"info": INFO}}
    for name in sorted(names):
        output[f"{name}.colorset/Contents.json"] = {
            "info": INFO, "colors": [color(light, name), {**color(dark, name),
                                    "appearances": [{"appearance": "luminosity", "value": "dark"}]}]}
    for path, contents in output.items():
        target = CATALOG / path
        data = json.dumps(contents, indent=2) + "\n"
        if check:
            if not target.exists() or target.read_text() != data:
                raise SystemExit(f"Regenerate iOS design colors: {path}")
        else:
            target.parent.mkdir(exist_ok=True, parents=True)
            target.write_text(data)
    extra = {str(p.relative_to(CATALOG)) for p in CATALOG.rglob("Contents.json")} - output.keys()
    if extra:
        raise SystemExit(f"Unexpected color assets: {sorted(extra)}")
    for theme in [light, dark]:
        pairs = [(f, "bg1") for f in ["fg1", "fg2", "fg3", "accent-text", *(f + "-text" for f in families)]]
        pairs += [(f + "-on-bg", f + "-bg") for f in families + ["accent"] if f + "-on-bg" in dark]
        for fg, bg in pairs:
            a, b = sorted(luminance(components(theme, k)) for k in (fg, bg))
            if (b + .05) / (a + .05) < 4.5:
                raise SystemExit(f"Insufficient text contrast: {fg} / {bg}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    generate(parser.parse_args().check)
