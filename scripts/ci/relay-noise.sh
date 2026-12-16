#!/usr/bin/env bash
set -euo pipefail

python3 scripts/noise/vendor.py
peer=$(mktemp -d)
trap 'rm -rf -- "$peer"' EXIT
python3 -m venv "$peer"
"$peer/bin/python" -m pip install --disable-pip-version-check --only-binary=:all: --require-hashes -r scripts/noise/requirements.txt
timeout 120 "$peer/bin/python" scripts/noise/interop.py
