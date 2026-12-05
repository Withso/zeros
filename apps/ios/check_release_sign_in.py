from pathlib import Path
import plistlib
import sys


def check_release_sign_in(app: Path, bundle_id: str):
    with (app / "Info.plist").open("rb") as file:
        info = plistlib.load(file)
    if info["CFBundleIdentifier"] != bundle_id:
        sys.exit(f"error: expected a {bundle_id} release app")

    # Only the ZEROS_NATIVE_SIGN_IN branch reads this key. Check the executable,
    # not Info.plist, which declares the key even when sign-in is compiled out.
    executable = (app / info["CFBundleExecutable"]).read_bytes()
    compiled_in = b"ZerosWorkOSClientID" in executable
    if compiled_in != (bundle_id == "build.zeros.ios.alpha"):
        sys.exit(f"error: unexpected native sign-in compilation for {bundle_id}")


if __name__ == "__main__":
    alpha, production = map(Path, sys.argv[1:])
    check_release_sign_in(alpha, "build.zeros.ios.alpha")
    check_release_sign_in(production, "build.zeros.ios")
