#!/bin/sh
set -eu
umask 077
exec 3>&2 2>/dev/null
fail() { printf '%s\n' "Zeros install failed. $1" >&3; exit 1; }
[ "$#" -eq 2 ] || fail 'Supply a loopback release or absolute folder and the trusted issuer public key file.'
source=$1
issuer=$2
for tool in uname mktemp rm chmod cp wc ssh-keygen git; do
  command -v "$tool" >/dev/null || fail "Missing $tool."
done
case $(uname -s) in
  Darwin) os=darwin; command -v shasum >/dev/null || fail 'Missing shasum.' ;;
  Linux) os=linux; command -v sha256sum >/dev/null || fail 'Missing sha256sum.' ;;
  *) fail 'Unsupported operating system.' ;;
esac
case $(uname -m) in
  x86_64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) fail 'Unsupported architecture.' ;;
esac
case "$source" in
  http://127.0.0.1:*)
    port=${source#http://127.0.0.1:}
    case "$port" in ''|*[!0-9]*) fail 'Expected a loopback port.' ;; esac
    command -v curl >/dev/null || fail 'Missing curl.' ;;
  /*) port= ;;
  *) fail 'Expected a loopback release or an absolute folder.' ;;
esac
[ -f "$issuer" ] || fail 'Missing issuer public key.'
read -r type key rest < "$issuer" || fail 'Invalid issuer public key.'
[ "$type" = ssh-ed25519 ] && [ -n "$key" ] || fail 'Expected an Ed25519 issuer public key.'
case "$key" in *[!A-Za-z0-9+/=]*) fail 'Invalid issuer public key.' ;; esac
case ${HOME-} in /*) ;; *) fail 'Missing absolute home directory.' ;; esac
tmp=$(mktemp -d "$HOME/.install-zeros.XXXXXXXX") || fail 'Check writable home and free space.'
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
printf 'zeros ssh-ed25519 %s\n' "$key" > "$tmp/allowed" || fail 'Check free space.'
fetch() {
  if [ -n "$port" ]; then
    curl -q -fsS --noproxy '*' --max-time 120 --max-filesize "$2" -o "$tmp/$1" "$source/$1" || return 1
  else
    [ -f "$source/$1" ] && [ ! -L "$source/$1" ] && cp "$source/$1" "$tmp/$1" || return 1
  fi
  [ "$(wc -c < "$tmp/$1")" -le "$2" ]
}
fetch index 16384 && fetch index.sig 4096 || fail 'Check the release location and free space.'
ssh-keygen -Y verify -f "$tmp/allowed" -I zeros -n zeros-host-release -s "$tmp/index.sig" < "$tmp/index" >/dev/null ||
  fail 'Check the release signature, issuer and OpenSSH 8.2 or newer.'
{
  read -r header || fail 'Missing platform.'
  [ "$header" = "zeros-host-v1 $os $arch" ] || fail "Expected a release for $os $arch."
  while read -r expected bytes name rest; do
    case "$name" in ''|[.-]*|*[!a-zA-Z0-9.-]*|allowed|index|index.sig) fail 'Invalid release filename.' ;; esac
    [ ! -e "$tmp/$name" ] && [ "$bytes" -gt 0 ] && [ "$bytes" -le 536870912 ] && fetch "$name" "$bytes" ||
      fail 'Check download integrity, permissions and free space.'
    if [ "$os" = darwin ]; then sum=$(shasum -a 256 < "$tmp/$name"); else sum=$(sha256sum < "$tmp/$name"); fi
    [ "${sum%% *}" = "$expected" ] && [ "$(wc -c < "$tmp/$name")" -eq "$bytes" ] || fail 'Release integrity check failed.'
  done
} < "$tmp/index"
chmod 700 "$tmp/node" || fail 'Missing runtime or permission.'
unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE
"$tmp/node" --no-global-search-paths "$tmp/manager.cjs" install-user 2>&3
