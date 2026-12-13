import os
from pathlib import Path
import plistlib
import stat
import sys

from check_release_sign_in import check_release_sign_in


archive = Path(sys.argv[1])
with (archive / "Info.plist").open("rb") as file:
    app = plistlib.load(file)["ApplicationProperties"]
if app["CFBundleIdentifier"] != "build.zeros.ios.alpha":
    sys.exit("error: expected a Zeros Alpha archive")

bundle = archive / "Products" / app["ApplicationPath"]
check_release_sign_in(bundle, "build.zeros.ios.alpha")
try:
    descriptor = os.open(bundle / "PrivacyInfo.xcprivacy", os.O_RDONLY | os.O_NOFOLLOW)
except OSError:
    sys.exit("error: archived app must carry PrivacyInfo.xcprivacy")
regular = stat.S_ISREG(os.fstat(descriptor).st_mode)
os.close(descriptor)
if not regular:
    sys.exit("error: archived app's PrivacyInfo.xcprivacy must be a regular file")
with (bundle / "Info.plist").open("rb") as file:
    info = plistlib.load(file)
if info.get("UIDeviceFamily") != [1]:
    sys.exit("error: archived app must declare iPhone-only UIDeviceFamily [1]")

orientations = info.get("UISupportedInterfaceOrientations~iphone", info.get("UISupportedInterfaceOrientations"))
if not isinstance(orientations, list) or set(orientations) != {
    "UIInterfaceOrientationPortrait",
    "UIInterfaceOrientationLandscapeLeft",
    "UIInterfaceOrientationLandscapeRight",
}:
    sys.exit("error: archived app must declare portrait and both landscape orientations for iPhone")
