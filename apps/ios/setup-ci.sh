#!/usr/bin/env bash
set -euo pipefail

version=26.6
if [[ "${SYSTEM:-}" == 27.* ]]; then version=27.0; fi
developer=/Applications/Xcode_$version.app/Contents/Developer
[[ -d "$developer" ]] || { echo "::error::Missing Xcode $version at $developer"; exit 1; }
sudo xcode-select -s "$developer"
xcodebuild -version

cd "$RUNNER_TEMP"
curl --fail --location --silent --show-error --output xcodegen.zip \
  https://github.com/yonaskolb/XcodeGen/releases/download/2.49.0/xcodegen.zip
echo 'ae5598b33a19ad1e23e775d6648f97375c3529c970905f489358a21055b65e53  xcodegen.zip' | shasum -a 256 -c -
unzip -q xcodegen.zip
echo "$RUNNER_TEMP/xcodegen/bin" >> "$GITHUB_PATH"
