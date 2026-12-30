#!/usr/bin/env bash
# Second step on a new voice Mac, after install-local-mac.sh: test the speed, then start the voice at login. Shares nothing.
# Safe to run again: an existing key and login service are kept.
set -euo pipefail
umask 077
source_dir=$(cd "$(dirname "$0")" && pwd)
runtime_dir=${1:-"$HOME/.local/share/a2z-jose-voice"}
agents=${A2Z_AGENTS_DIR:-"$HOME/Library/LaunchAgents"}
label=com.a2z.jose.voice
plist="$agents/$label.plist"
[[ -x "$runtime_dir/venv/bin/python" && -f "$runtime_dir/models/kokoro-v1_0.pth" ]] || { echo 'Run install-local-mac.sh first.' >&2; exit 1; }
if [[ -e $plist ]]; then echo 'The login service is already installed. Nothing was changed.'; exit 0; fi
# A free port, so another program is never tested by mistake.
test_port=$("$runtime_dir/venv/bin/python" -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')

mkdir -p "$runtime_dir/service" "$runtime_dir/logs" "$agents"
cp "$source_dir/run-local-mac.sh" "$source_dir/start-mac.sh" "$source_dir/device-key.py" "$runtime_dir/service/"
[[ -s "$runtime_dir/tts-key" ]] || openssl rand -hex 32 | tr -d '\n' > "$runtime_dir/tts-key"

echo 'Testing the speed. This takes about a minute.'
TTS_KEY=$(cat "$runtime_dir/tts-key")
export TTS_KEY
/bin/bash "$runtime_dir/service/run-local-mac.sh" "$runtime_dir" "$test_port" > "$runtime_dir/logs/speed-test.log" 2>&1 &
trial=$!
trap 'kill "$trial" 2>/dev/null || true' EXIT
up=
for _ in $(seq 120); do
  if curl -fsS -m 2 "http://127.0.0.1:$test_port/health" >/dev/null 2>&1; then up=1; break; fi
  kill -0 "$trial" 2>/dev/null || break
  sleep 1
done
[[ -n $up ]] || { echo "The voice did not start, so its speed is not known. See $runtime_dir/logs/speed-test.log" >&2; exit 1; }
# The same limits as the Windows voice computers (windows-host.py). The trial listens on this Mac only.
if ! "$runtime_dir/venv/bin/python" - "$source_dir" "$test_port" "$runtime_dir/speed.json" <<'PY'
import importlib.util, json, os, sys
from pathlib import Path
source, port, out = sys.argv[1:]
key = os.environ["TTS_KEY"]
sys.path.insert(0, source)
import benchmark
spec = importlib.util.spec_from_file_location("host", Path(source) / "windows-host.py")
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
url = "http://127.0.0.1:%s/" % port
try:
    result = host.verdict([benchmark.measure(url, text, key) for text in benchmark.SHORT], benchmark.measure(url, benchmark.LONG, key))
except Exception as error:
    result = {"passed": False, "reason": type(error).__name__}
Path(out).write_text(json.dumps(result))
print(json.dumps(result, indent=2))
raise SystemExit(0 if result["passed"] else 1)
PY
then
  echo 'Speed test FAILED. Do not use this Mac for the voice. Nothing starts at login.' >&2
  exit 1
fi
kill "$trial" 2>/dev/null || true
wait "$trial" 2>/dev/null || true
trap - EXIT

/usr/bin/python3 - "$plist" "$label" "$runtime_dir" "$HOME" <<'PY'
import plistlib, sys
path, label, runtime, home = sys.argv[1:]
logs = runtime + "/logs/" + label
with open(path, "xb") as file:
    plistlib.dump({"Label": label, "ProgramArguments": ["/bin/bash", runtime + "/service/start-mac.sh", runtime], "WorkingDirectory": runtime,
        "EnvironmentVariables": {"HOME": home, "PATH": "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", "PYTHONDONTWRITEBYTECODE": "1"},
        "RunAtLoad": True, "KeepAlive": True, "ThrottleInterval": 10, "ExitTimeOut": 15,
        "StandardOutPath": logs + ".out.log", "StandardErrorPath": logs + ".err.log"}, file)
PY
[[ -n ${A2Z_AGENTS_DIR:-} ]] || launchctl bootstrap "gui/$(id -u)" "$plist"
echo 'The voice starts at login. Next: bash setup-tailnet.sh'
