#!/usr/bin/env bash
# Local wrapper. Arguments are instance, zone, and VM directory, or --save-only.
set -Eeuo pipefail
trap 'echo "Script failed at line $LINENO." >&2' ERR
cd "$(dirname "$0")/.."
if [[ ${1:-} == --save-only ]]; then
  docker buildx build --platform linux/amd64 -t a2z-mcp:latest --load .
  docker buildx build --platform linux/amd64 --target sandbox -t a2z-dev-sandbox:trusted --load .
  docker save a2z-mcp:latest a2z-dev-sandbox:trusted | gzip -1 > a2z-mcp-image.tar.gz
  echo 'Wrote a2z-mcp-image.tar.gz with both images. See deploy/VM-SETUP.md for the release commands.'
  exit 0
fi
export INSTANCE="${1:-${INSTANCE:-a2z-mcp}}" ZONE="${2:-${ZONE:-us-west1-b}}"
if [[ -n ${3:-} ]]; then
  export REMOTE_DIR="${3/#\~\//\/home\/jrjpickar\/}"
  [[ $REMOTE_DIR == /* ]] || export REMOTE_DIR="/home/jrjpickar/$REMOTE_DIR"
fi
export A2Z_SSH_KEY="${A2Z_SSH_KEY:-$HOME/.ssh/a2z-gcp}"
[[ -f $A2Z_SSH_KEY ]] || { echo 'SSH key unavailable. Configure A2Z_SSH_KEY.' >&2; exit 1; }
exec bash deploy/cloudshell-deploy.sh
