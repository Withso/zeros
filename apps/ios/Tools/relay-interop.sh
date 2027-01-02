#!/bin/bash
set -euo pipefail
source_dir=${1:?Supply the protocol source directory}
tools=$(cd "$(dirname "$0")" && pwd)
relay="$tools/../Sources/ZerosCore/Relay"
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
swiftc -swift-version 6 -parse-as-library "$relay"/{DeviceSigner,NoiseNK,Relay*}.swift \
    "$tools/RelayInterop.swift" -o "$temp/device"
node --import tsx "$tools/relay-interop.mjs" "$source_dir" "$temp/device"
