#!/usr/bin/env bash
set -euo pipefail
runtime_dir=${1:-"$HOME/.local/share/a2z-jose-voice"}
port=${2:-8880}
if [[ ! -f "$runtime_dir/models/kokoro-v1_0.pth" || ! -x "$runtime_dir/venv/bin/uvicorn" ]]; then
  printf 'Run install-local-mac.sh first.\n' >&2
  exit 1
fi
export TTS_MODEL="$runtime_dir/models/kokoro-v1_0.pth"
export TTS_VOICES="$runtime_dir/models/am_michael.pt"
export TTS_VOICE=am_michael
export HF_HOME="$runtime_dir/hf-cache"
export HF_HUB_OFFLINE=1
export TRANSFORMERS_OFFLINE=1
export PYTHONDONTWRITEBYTECODE=1
# Written by setup-tailnet.sh. Lets the call page use this service directly over Tailscale.
if [[ -s "$runtime_dir/pass-secret" ]]; then
  TTS_PASS_SECRET=$(cat "$runtime_dir/pass-secret")
  export TTS_PASS_SECRET
  export TTS_ALLOW_ORIGIN=${TTS_ALLOW_ORIGIN:-https://a2zmcpv1.netlify.app}
fi
# One line for each Donut computer, written by device-key.sh: a name and a hash, never the key.
if [[ -f "$runtime_dir/device-keys" ]]; then
  export TTS_DEVICE_KEYS="$runtime_dir/device-keys"
fi
exec "$runtime_dir/venv/bin/uvicorn" --app-dir "$runtime_dir/service" app:app \
  --host 127.0.0.1 --port "$port" --workers 1 --no-access-log
