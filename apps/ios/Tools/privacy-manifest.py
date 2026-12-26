"""Check that App/PrivacyInfo.xcprivacy declares every required-reason API the shipped Swift calls, and that built apps
carry it. Apple refuses uploads that call these APIs without a declared reason.

    python3 Tools/privacy-manifest.py               # sources against the manifest
    python3 Tools/privacy-manifest.py A.app B.app   # and each built app holds that manifest
"""
import os
from pathlib import Path
import plistlib
import re
import stat
import sys


ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "App" / "PrivacyInfo.xcprivacy"
# Code that ships in the app. Tests and tools never reach a user's phone.
SHIPPED = [ROOT / "App", ROOT / "ShareExtension", ROOT / "Sources" / "ZerosCore"]

# Apple's required-reason API list: https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api
CATEGORIES = {
    "NSPrivacyAccessedAPICategoryFileTimestamp": r"\b(?:creationDate|modificationDate|fileModificationDate|"
        r"contentModificationDateKey|creationDateKey|attributesOfItem|getattrlist\w*|fgetattrlist|[fl]?stat(?:at)?)\b",
    "NSPrivacyAccessedAPICategorySystemBootTime": r"\b(?:systemUptime|mach_absolute_time)\b",
    "NSPrivacyAccessedAPICategoryDiskSpace": r"\b(?:volume(?:Available|Total)Capacity\w*|systemFreeSize|systemSize|"
        r"f?statv?fs)\b",
    "NSPrivacyAccessedAPICategoryActiveKeyboards": r"\bactiveInputModes\b",
    "NSPrivacyAccessedAPICategoryUserDefaults": r"\b(?:UserDefaults|NSUserDefaults|AppStorage)\b",
}


STRING_START = re.compile(r'(#*)("""|")')


def code(text):
    """Swift source without comments or string literal text, so a mention in prose doesn't count as a call. The code
    inside a string's \\( ... ) interpolation stays. One pass, so the cost is linear in the file."""
    out, frames, depth, i, n = [], [], 0, 0, len(text)
    while i < n:
        if depth:
            if text.startswith("/*", i):
                depth, i = depth + 1, i + 2
            elif text.startswith("*/", i):
                depth, i = depth - 1, i + 2
            else:
                i += 1
            continue
        frame = frames[-1] if frames else None
        if frame is None or frame[0] == "code":
            if text.startswith("//", i):
                end = text.find("\n", i)
                i = n if end < 0 else end
            elif text.startswith("/*", i):
                depth, i = 1, i + 2
            elif match := STRING_START.match(text, i):
                frames.append(["string", match.group(1), match.group(2) == '"""'])
                out.append(" ")
                i = match.end()
            else:
                if frame is not None and text[i] == "(":
                    frame[1] += 1
                elif frame is not None and text[i] == ")":
                    if frame[1] == 0:
                        frames.pop()
                        out.append(" ")
                        i += 1
                        continue
                    frame[1] -= 1
                out.append(text[i])
                i += 1
            continue
        _, hashes, multiline = frame
        close = ('"""' if multiline else '"') + hashes
        escape = "\\" + hashes
        if text.startswith(close, i):
            frames.pop()
            out.append(" ")
            i += len(close)
        elif text.startswith(escape + "(", i):
            frames.append(["code", 0])
            out.append(" ")
            i += len(escape) + 1
        elif text.startswith(escape, i):
            i += len(escape) + 1
        else:
            if text[i] == "\n" and not multiline:
                frames.pop()
            i += 1
    return "".join(out)


def read_manifest(path):
    """The file's bytes, read through one descriptor that refuses a symbolic link; None if it isn't a regular file."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        return None
    if not stat.S_ISREG(os.fstat(descriptor).st_mode):
        os.close(descriptor)
        return None
    with os.fdopen(descriptor, "rb") as file:
        return file.read()


def used():
    found = {}
    for folder in SHIPPED:
        for path in sorted(folder.rglob("*.swift")):
            source = code(path.read_text(encoding="utf-8"))
            for category, pattern in CATEGORIES.items():
                if re.search(pattern, source):
                    found.setdefault(category, []).append(path.relative_to(ROOT).as_posix())
    return found


def main(apps):
    manifest_bytes = read_manifest(MANIFEST)
    if manifest_bytes is None:
        sys.exit(f"error: {MANIFEST.relative_to(ROOT)} is missing or not a regular file")
    manifest = plistlib.loads(manifest_bytes)
    errors = []
    if manifest.get("NSPrivacyTracking") is not False:
        errors.append("NSPrivacyTracking must be false: the app does not track")
    if manifest.get("NSPrivacyTrackingDomains", []) != []:
        errors.append("NSPrivacyTrackingDomains must be empty")
    declared = {}
    for entry in manifest.get("NSPrivacyAccessedAPITypes", []):
        reasons = entry.get("NSPrivacyAccessedAPITypeReasons", [])
        if not reasons:
            errors.append(f"{entry.get('NSPrivacyAccessedAPIType')} lists no reason")
        declared[entry.get("NSPrivacyAccessedAPIType")] = reasons
    for category, files in used().items():
        if category not in declared:
            errors.append(f"{category} is used by {', '.join(files)} but has no reason in the manifest")
    for category in declared:
        if category not in CATEGORIES:
            errors.append(f"{category} is not a known required-reason category")
    for app in apps:
        built = read_manifest(Path(app) / "PrivacyInfo.xcprivacy")
        if built is None:
            errors.append(f"{app} has no PrivacyInfo.xcprivacy")
        elif plistlib.loads(built) != manifest:
            errors.append(f"{app} carries a different PrivacyInfo.xcprivacy")
    for error in errors:
        print(f"error: {error}", file=sys.stderr)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
