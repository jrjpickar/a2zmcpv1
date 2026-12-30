#!/bin/bash
# Started by the login service com.a2z.jose.voice (mac-login-service.sh). The key stays in its file; it is never an argument.
set -euo pipefail
TTS_KEY="$(cat "$1/tts-key")"
export TTS_KEY
exec /bin/bash "$1/service/run-local-mac.sh" "$1"
