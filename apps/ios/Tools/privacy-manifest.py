"""Check that App/PrivacyInfo.xcprivacy declares every required-reason API the shipped Swift calls, and that built apps
carry it. Apple refuses uploads that call these APIs without a declared reason.

    python3 Tools/privacy-manifest.py               # sources against the manifest
    python3 Tools/privacy-manifest.py A.app B.app   # and each built app holds that manifest
"""
from pathlib import Path
import plistlib
import re
import sys


ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "App" / "PrivacyInfo.xcprivacy"
# Code that ships in the app. Tests and tools never reach a user's phone.
SHIPPED = [ROOT / "App", ROOT / "Sources" / "ZerosCore"]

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


def code(text):
    """Swift source without comments or string literals, so a mention in prose doesn't count as a call."""
    text = re.sub(r'"""(?:.|\n)*?"""', '""', text)
    text = re.sub(r'"(?:\\.|[^"\\\n])*"', '""', text)
    text = re.sub(r"/\*(?:.|\n)*?\*/", "", text)
    return re.sub(r"//[^\n]*", "", text)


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
    if not MANIFEST.is_file():
        sys.exit(f"error: {MANIFEST.relative_to(ROOT)} is missing")
    manifest_bytes = MANIFEST.read_bytes()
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
        built = Path(app) / "PrivacyInfo.xcprivacy"
        if not built.is_file():
            errors.append(f"{app} has no PrivacyInfo.xcprivacy")
        elif plistlib.loads(built.read_bytes()) != manifest:
            errors.append(f"{app} carries a different PrivacyInfo.xcprivacy")
    for error in errors:
        print(f"error: {error}", file=sys.stderr)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
