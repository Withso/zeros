from pathlib import Path
import plistlib
import sys

# Debug-only launch modes, sample data and preview screens. A release app
# carries none of them, so testers never see sample rows or inert actions.
DEBUG_ONLY_MARKERS = (
    b"-fixture-account",
    b"-design-gallery",
    b"-scripted-sign-in",
    b"-zeros-test-server",
    b"FixtureTransport",
    b"DesignGallery",
    b"NewWorkspace",
)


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
    check_release_contents(app, executable)


def check_release_contents(app: Path, executable: bytes):
    fixtures = sorted(path.name for path in app.rglob("Fixture*.json"))
    if fixtures:
        sys.exit(f"error: release app bundles debug fixtures: {', '.join(fixtures)}")
    leaked = [marker.decode() for marker in DEBUG_ONLY_MARKERS if marker in executable]
    if leaked:
        sys.exit(f"error: release executable contains debug-only code: {', '.join(leaked)}")


if __name__ == "__main__":
    alpha, production = map(Path, sys.argv[1:])
    check_release_sign_in(alpha, "build.zeros.ios.alpha")
    check_release_sign_in(production, "build.zeros.ios")
