#!/bin/bash
set -eu
umask 077
log="$RUNNER_TEMP/xcodebuild-${1#-}.log"
if xcodebuild "$@" >"$log" 2>&1; then
  exit 0
else
  status=$?
  grep -i 'error:' "$log" || true
  tail -n 40 "$log"
  exit "$status"
fi
