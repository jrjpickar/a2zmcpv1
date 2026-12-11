#!/usr/bin/env bash
# One-time VM preparation. This is a production configuration change; run only after approval.
set -euo pipefail
ssh_uid=$(id -u)
app_gid=$(sudo docker exec a2z-mcp id -g)
if [[ -L /run/a2z-voice ]]; then
  printf 'Refusing a symlink at the private speech directory.\n' >&2
  exit 1
fi
sudo install -d -m 2710 -o "$ssh_uid" -g "$app_gid" /run/a2z-voice
printf 'd /run/a2z-voice 2710 %s %s -\n' "$ssh_uid" "$app_gid" | sudo tee /etc/tmpfiles.d/a2z-voice.conf >/dev/null
printf 'Private speech directory prepared. App routing has not been changed.\n'
