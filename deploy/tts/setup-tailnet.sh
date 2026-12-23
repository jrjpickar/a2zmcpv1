#!/usr/bin/env bash
# Share this Mac's Kokoro with the call page over Tailscale only. Run on the voice Mac, with Tailscale on.
set -euo pipefail
umask 077
source_dir=$(cd "$(dirname "$0")" && pwd)
runtime_dir=${1:-"$HOME/.local/share/a2z-jose-voice"}
ts=$(command -v tailscale || echo /Applications/Tailscale.app/Contents/MacOS/Tailscale)
[[ -s "$runtime_dir/tts-key" ]] || { echo 'Install the voice service first.' >&2; exit 1; }
"$ts" status >/dev/null || { echo 'Turn Tailscale on first.' >&2; exit 1; }
if [[ $("$ts" funnel status 2>/dev/null || true) == *'Funnel on'* ]]; then
  echo 'Funnel is on, so this Mac shares something with the public internet. Turn it off first. Nothing was changed.' >&2; exit 1
fi
current=$("$ts" serve status 2>/dev/null || true)
if [[ -n $current && $current != *'No serve config'* && $current != *'127.0.0.1:8880'* ]]; then
  printf 'This Mac already shares something else. Nothing was changed.\n%s\n' "$current" >&2; exit 1
fi
[[ -s "$runtime_dir/pass-secret" ]] || openssl rand -hex 32 > "$runtime_dir/pass-secret"
# Made before the restart, so a computer added later with device-key.sh works at once.
[[ -f "$runtime_dir/device-keys" ]] || : > "$runtime_dir/device-keys"
backup="$runtime_dir/service-before-tailnet"
[[ -d $backup ]] || cp -R "$runtime_dir/service" "$backup"
cp "$source_dir/app.py" "$source_dir/engine.py" "$source_dir/run-local-mac.sh" "$runtime_dir/service/"
launchctl kickstart -k "gui/$(id -u)/com.a2z.jose.voice"
for _ in $(seq 60); do curl -fsS -m 2 http://127.0.0.1:8880/health >/dev/null 2>&1 && break; sleep 1; done
curl -fsS -m 2 http://127.0.0.1:8880/health >/dev/null
# "serve" is private to the tailnet. Never use "funnel" here: that is public.
"$ts" serve --bg --https=443 http://127.0.0.1:8880
"$ts" serve status
printf '\nSet VOICE_TAILNET_SECRET in Netlify to the contents of:\n%s\n' "$runtime_dir/pass-secret"
