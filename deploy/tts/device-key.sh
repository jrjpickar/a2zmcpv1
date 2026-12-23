#!/usr/bin/env bash
# Let one computer's Donut use this computer's voice over Tailscale. Run on each voice computer.
#   device-key.sh add <name>           makes a pairing file for that computer
#   device-key.sh add <name> backup    the same, on a voice computer that is a backup for the main one
#   device-key.sh remove <name>   refuses that computer from now on
#   device-key.sh list            names only
# The service keeps only a hash of each key. The key itself is only in the pairing file, and is never printed.
set -euo pipefail
umask 077
action=${1:-list} name=${2:-} role=${3:-main}
runtime_dir=${A2Z_VOICE_DIR:-"$HOME/.local/share/a2z-jose-voice"}
keys="$runtime_dir/device-keys"
[[ -d $runtime_dir ]] || { echo 'Install the voice service first.' >&2; exit 1; }
[[ $action == list || $name =~ ^[a-z0-9-]{1,40}$ ]] || { echo 'Give the computer a name: small letters, digits and dashes.' >&2; exit 1; }

# Every line but this computer's, into a new file.
without() { if [[ -f $keys ]]; then awk -v name="$name" '$1 != name' "$keys"; fi > "$keys.new"; }

case $action in
  list) [[ ! -f $keys ]] || awk '{print $1}' "$keys" ;;
  remove)
    without
    mv "$keys.new" "$keys"
    rm -f "$runtime_dir/devices/$name"/tailnet-voice*.json
    echo "$name can no longer use this voice." ;;
  add)
    [[ $role == main || $role == backup ]] || { echo 'The last word can only be backup.' >&2; exit 1; }
    url=${A2Z_VOICE_URL:-}
    if [[ -z $url ]]; then
      ts=$(command -v tailscale || echo /Applications/Tailscale.app/Contents/MacOS/Tailscale)
      url=$("$ts" serve status 2>/dev/null | awk '$1 ~ /^https:/ && !seen++ {print $1}')
    fi
    [[ $url =~ ^https://[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$ ]] || { echo 'Run setup-tailnet.sh first.' >&2; exit 1; }
    key=$(openssl rand -hex 32)
    hash=$(printf '%s' "$key" | openssl dgst -sha256 | awk '{print $NF}')
    without
    printf '%s %s\n' "$name" "$hash" >> "$keys.new"
    mv "$keys.new" "$keys"
    mkdir -p "$runtime_dir/devices/$name"
    # Donut tries tailnet-voice.json first, then the files with a computer name.
    host=${url#https://}
    suffix=; [[ $role == main ]] || suffix="-${host%%.*}"
    rm -f "$runtime_dir/devices/$name"/tailnet-voice*.json
    file="$runtime_dir/devices/$name/tailnet-voice$suffix.json"
    printf '{"url":"%s","key":"%s"}\n' "$url" "$key" > "$file"
    printf 'Pairing file for %s:\n%s\nNext steps: docs/TAILNET-VOICE.md\n' "$name" "$file" ;;
  *) echo 'Use add, remove or list.' >&2; exit 1 ;;
esac
