#!/usr/bin/env bash
# Run as root from the trusted updater or a checked-out main release.
set -Eeuo pipefail
trap 'echo "Script failed at line $LINENO." >&2' ERR
source_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
install -D -m 0644 "$source_dir/dev-sandbox.py" /usr/local/lib/a2z/dev-sandbox.py
install -m 0644 "$source_dir/a2z-dev-sandbox.service" "$source_dir/a2z-dev-sandbox.socket" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now a2z-dev-sandbox.socket
systemctl try-restart a2z-dev-sandbox.service
