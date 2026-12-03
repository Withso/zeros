#!/bin/sh
# Entrypoint of the Zeros Dev preview web container (apps/web/Dockerfile.preview).
#
# Pages Functions see only the variables passed here as --binding flags; the
# rest of the container environment never reaches their `env`. Each value is
# read at start, so the image itself carries none.
set -eu

fail() {
  echo "preview-serve: $1" >&2
  exit 1
}

# Without these the Functions fall back to the Production API and app origins.
lease=${ZEROS_PREVIEW_LEASE:-}
case $lease in
  "" | *[!0-9a-f]*) fail "ZEROS_PREVIEW_LEASE must be 12 lowercase hex characters" ;;
esac
[ "${#lease}" -eq 12 ] || fail "ZEROS_PREVIEW_LEASE must be 12 lowercase hex characters"
[ -n "${CONTROL_PLANE_URL:-}" ] || fail "CONTROL_PLANE_URL is required"
[ -n "${APP_ORIGIN:-}" ] || fail "APP_ORIGIN is required"

set --
for name in CONTROL_PLANE_URL ZEROS_PREVIEW_LEASE APP_ORIGIN AUTH_PROVIDER; do
  value=$(printenv "$name" || true)
  if [ -n "$value" ]; then
    set -- "$@" --binding "$name=$value"
  fi
done

# Keep the date in step with the `dev` scripts in apps/web/package.json.
exec ./node_modules/.bin/wrangler pages dev dist \
  --ip 0.0.0.0 \
  --port "${PORT:-8080}" \
  --compatibility-date=2026-07-10 \
  --show-interactive-dev-session=false \
  "$@"
