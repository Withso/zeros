#!/bin/bash
set -eu
umask 077
log="$RUNNER_TEMP/xcodebuild-${1#-}.log"
if xcodebuild "$@" >"$log" 2>&1; then
  exit 0
else
  status=$?
  python3 testflight_log.py "$log" || true
  exit "$status"
fi
