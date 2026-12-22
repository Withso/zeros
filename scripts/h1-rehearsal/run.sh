#!/bin/bash
# HANDOVER ONLY, never merge. From this checkout's root:
#   scripts/h1-rehearsal/run.sh <account.json> [seconds]
# H1_STOP=1 ends after chat-stored. Needs Xvfb, dbus, gnome-keyring, lsof and bun 1.4.5 on PATH.
root=$PWD; account=$1; limit=${2:-400}; log=$root/.tmp/h1-run.log; mkdir -p $root/.tmp
hand=$(mktemp -d /tmp/h1-hand-XXXX); run=$(mktemp -d /tmp/h1-run-XXXX); install -m 600 "$account" $hand/account.json
export ZEROS_TEST_HANDOVER=$hand ZEROS_TEST_OWN_MAC=1 ZEROS_TEST_INSTALLED_APP="$root/.tmp/linux/Zeros Dev" NO_COLOR=1 XDG_RUNTIME_DIR=$run
xvfb-run -a -s "-screen 0 1440x900x24" dbus-run-session -- bash -c '
 echo -n rehearsal | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1; sleep 1
 timeout '$limit' node node_modules/vitest/vitest.mjs run --config vitest.config.ts apps/desktop/electron/remote-hosts/__tests__/installed-desktop.test.ts -t "sends once through the installed Mac window"' > $log 2>&1
echo rc=$?; grep -aE "zeros-own-mac|^H1|Tests " $log | cut -c1-900
[ -f $hand/own-mac-window.png ] && mv $hand/own-mac-window.png $root/.tmp/h1-window.png
rm -f $hand/account.json; rmdir $hand 2>/dev/null; echo "log: $log. After a timeout, stop this checkout's zeros-engine and remove /tmp/zeros-installed-* and $run"
