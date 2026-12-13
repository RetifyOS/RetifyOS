#!/bin/sh
set -eu
cd "$(dirname "$0")"
command -v docker >/dev/null || { echo "Install Docker with Compose v2." >&2; exit 1; }
docker compose version >/dev/null
RETIFY_PREVIEW_TOKEN=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
[ "${#RETIFY_PREVIEW_TOKEN}" = 64 ] || exit 1
export RETIFY_PREVIEW_TOKEN
docker compose -f compose.preview.yaml up --build -d --wait
printf 'Local preview at http://127.0.0.1:8787/\nTemporary login token (keep private)\n%s\n' "$RETIFY_PREVIEW_TOKEN"
