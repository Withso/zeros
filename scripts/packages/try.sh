#!/bin/sh
# Installs signed packages with install.sh itself before anybody else gets them: `sh scripts/packages/try.sh <signed folder>`,
# Alpha's, or those that ZEROS_PACKAGE_CHANNEL names.
# Only `curl` is a stand-in, which takes the files from that folder. Nothing of this account's own is touched.
set -eu
signed=$(cd "$1" && pwd)
case ${ZEROS_PACKAGE_CHANNEL-alpha} in
  alpha) script=install.sh folder=.local-zeros-alpha title='Zeros Alpha' ;;
  production) script=apps/web/public/install.sh folder=.local-zeros title=Zeros ;;
  *) echo "Expected alpha or production"; exit 1 ;;
esac
# A short path: macOS allows no long ones for sockets.
home=$(mktemp -d /tmp/zt.XXXXXX)
trap 'chmod -R u+w "$home"; rm -rf "$home"' EXIT
mkdir "$home/bin"
cat > "$home/bin/curl" <<'CURL'
#!/bin/sh
while [ $# -gt 0 ]; do
  case $1 in -o) out=$2; shift ;; --proto|--max-redirs|--max-time|--max-filesize) shift ;; -*) ;; *) url=$1 ;; esac
  shift
done
cp "$SIGNED/${url##*/}" "$out"
CURL
chmod 700 "$home/bin/curl"
# The language as a Terminal has it: a Mac's shell reads letters by it.
in_home() { env -i LANG=en_US.UTF-8 HOME="$home" SIGNED="$signed" PATH="$home/bin:/usr/bin:/bin:/usr/sbin" "$@"; }
install() { in_home sh < "$script"; }
install
zeros=$home/$folder/install/zeros
in_home "$zeros" build-version | grep "^$title [0-9]"
in_home "$zeros" host doctor --json | grep -q '"git":true'
# Its own server and Relay, and no way to name another.
if said=$(in_home "$zeros" whoami </dev/null 2>&1); then echo "Expected nobody to be signed in"; exit 1; fi
[ "$said" = "Signed out. Run ~/$folder/install/zeros login first." ] || { echo "$said"; exit 1; }
if said=$(in_home "$zeros" setup </dev/null 2>&1); then echo "Expected setup to need a terminal"; exit 1; fi
[ "$said" = "~/$folder/install/zeros setup asks a few questions, so it needs a terminal." ] || { echo "$said"; exit 1; }
for option in '--preview zd-1/000000000000' '--relay https://example.com'; do
  # shellcheck disable=SC2086
  if in_home "$zeros" host start --profile "$home/p" $option 2>/dev/null; then echo "Took $option"; exit 1; fi
done
install | grep -q '^Reused '
in_home "$zeros" uninstall
[ ! -e "$home/$folder" ]
echo "Installed, started and removed."
