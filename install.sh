#!/bin/sh
# Installs Zeros Alpha for this account: curl -fsSL https://raw.githubusercontent.com/Withso/zeros/main/install.sh | sh
# Everything it loads is checked against the key below before anything of it runs. It needs no administrator, changes no
# file of yours and starts nothing. The program lies in ~/.local-zeros-alpha.
zeros_install() {
  set -eu
  umask 077
  from=https://github.com/Withso/zeros/releases/download/zeros-alpha
  key=AAAAC3NzaC1lZDI1NTE5AAAAIElJ1+pbNxBP3OdQkhPUfgOUSOOcvF/j+Hdfk1JW1One # gitleaks:allow
  # A second one that counts as well, for the day when the first one has to go. Alpha has none.
  spare=
  fail() { printf '%s\n' "Zeros wasn't installed. $1" >&2; exit 1; }
  [ -n "$key" ] || fail 'There is no package yet.'
  case $(uname -s) in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail 'It runs on macOS and Linux.' ;;
  esac
  case $(uname -m) in
    x86_64) arch=x64 ;;
    arm64|aarch64) arch=arm64 ;;
    *) fail 'This processor is not supported.' ;;
  esac
  [ "$os-$arch" != darwin-x64 ] || fail 'On a Mac it needs an Apple chip.'
  command -v ssh-keygen >/dev/null || fail 'Install the OpenSSH client first. Its package is called openssh-client or openssh-clients.'
  for tool in curl mktemp sed; do command -v "$tool" >/dev/null || fail "Install $tool first."; done
  if [ "$os" = darwin ]; then sum='shasum -a 256'; else sum=sha256sum; fi
  command -v "${sum%% *}" >/dev/null || fail "Install ${sum%% *} first."
  case ${HOME-} in /*) ;; *) fail 'This account has no home folder.' ;; esac
  tmp=$(mktemp -d "$HOME/.install-zeros.XXXXXXXX") || fail 'Your home folder is full or not writable.'
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 1' HUP INT TERM
  # GitHub sends each download on to its own file server, once.
  load() {
    for wait in 1 4 0; do
      at=$(curl -q -fsSL --proto =https --max-redirs 1 --max-time 600 --max-filesize "$3" -w '%{url_effective}' -o "$tmp/$2" "$from/$1" 2>/dev/null) && break
      [ "$wait" != 0 ] || return 1
      sleep "$wait"
    done
    case $at in https://*/*) ;; *) return 1 ;; esac
    at=${at#https://}
    case ${at%%/*} in github.com|*.githubusercontent.com) ;; *) return 1 ;; esac
    [ "$(wc -c < "$tmp/$2")" -le "$3" ]
  }
  printf '%s\n' "Loading Zeros Alpha for $os ${arch}…" >&2
  load "zeros-$os-$arch" list 32768 || fail 'Its packages could not be loaded. Check the connection and try again.'
  sed '/^-----BEGIN SSH SIGNATURE-----$/,$d' "$tmp/list" > "$tmp/index"
  sed -n '/^-----BEGIN SSH SIGNATURE-----$/,$p' "$tmp/list" > "$tmp/index.sig"
  for one in $key $spare; do printf 'zeros ssh-ed25519 %s\n' "$one"; done > "$tmp/allowed"
  ssh-keygen -Y verify -f "$tmp/allowed" -I zeros -n zeros-host-release -s "$tmp/index.sig" < "$tmp/index" >/dev/null 2>&1 ||
    fail 'Its signature does not match. Nothing was started. This needs OpenSSH 8.2 or newer.'
  {
    read -r header || fail 'Its list is empty.'
    [ "$header" = "zeros-host-v1 $os $arch" ] || fail "That package is not for $os $arch."
    while read -r digest bytes name rest; do
      case "$name" in ''|[.-]*|*[!a-zA-Z0-9.-]*|allowed|list|index|index.sig) fail 'Its list is damaged.' ;; esac
      case "$digest" in ''|*[!a-f0-9]*) fail 'Its list is damaged.' ;; esac
      case "$bytes" in ''|*[!0-9]*) fail 'Its list is damaged.' ;; esac
      [ ! -e "$tmp/$name" ] && [ "$bytes" -gt 0 ] && [ "$bytes" -le 536870912 ] || fail 'Its list is damaged.'
      load "$digest" "$name" "$bytes" || fail 'A file could not be loaded. Check the connection and the free space, then try again.'
      got=$($sum < "$tmp/$name")
      [ "${got%% *}" = "$digest" ] && [ "$(wc -c < "$tmp/$name")" -eq "$bytes" ] || fail 'A file was damaged on the way. Try again.'
    done
  } < "$tmp/index"
  rm "$tmp/list" "$tmp/index" "$tmp/index.sig" "$tmp/allowed"
  chmod 700 "$tmp/node" || fail 'Its list is damaged.'
  unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE
  "$tmp/node" --no-global-search-paths -e 'for (const file of process.argv.slice(1)) process.dlopen({ exports: {} }, file)' "$tmp/sqlite.node" "$tmp/pty.node" >/dev/null 2>&1 ||
    fail 'Its program does not start on this system. It needs macOS 13.5, or a Linux with glibc 2.34 such as Ubuntu 22.04, Debian 12 or Amazon Linux 2023, or newer. Alpine is not supported.'
  "$tmp/node" --no-global-search-paths "$tmp/manager.cjs" install-user </dev/null
}
zeros_install
