#!/usr/bin/env bash
# Capped speed test on the VM. Run only after it is approved. It publishes no port, has no network, and removes its container.
# It also times the MCP app's own health check before and during the test, to show whether the app is slowed.
# Usage: ./bench.sh [tiny.en|base.en|small.en]     needs ./models/<name> (fetch-models.py) and ./samples (make-samples.sh)
set -euo pipefail
cd "$(dirname "$0")"
model=${1:-base.en}
[ -f "models/$model/model.bin" ] || { echo "Missing models/$model. Run: python3 fetch-models.py $model" >&2; exit 1; }
app=${APP_HEALTH_URL:-http://127.0.0.1:8080/health}
health() { # worst and median of the app's health check, in milliseconds. A failed check counts as 5000.
  for _ in $(seq 1 "$1"); do curl -fsS -o /dev/null -m 5 -w '%{time_total}\n' "$app" 2>/dev/null || echo 5; sleep 0.5; done |
    sort -n | awk '{v[NR]=$1*1000} END {printf "median %.0f ms, worst %.0f ms\n", v[int((NR+1)/2)], v[NR]}'
}
docker build -q -t a2z-stt:benchmark . >/dev/null
echo "MCP app before: $(health 20)"
docker run --rm --init --name a2z-stt-benchmark --cpus=1.5 --cpu-shares=256 --memory=1024m --memory-swap=1024m --pids-limit=64 \
  --oom-score-adj=500 --network=none --read-only --tmpfs /tmp:rw,size=32m,mode=1777 --security-opt no-new-privileges --cap-drop ALL \
  -e STT_MODEL_DIR="/models/$model" -e STT_THREADS="${STT_THREADS:-2}" \
  --mount type=bind,src="$PWD/models",dst=/models,readonly --mount type=bind,src="$PWD/samples",dst=/samples,readonly \
  --entrypoint sh a2z-stt:benchmark /app/run-benchmark.sh &
test_pid=$!
trap 'docker rm -f a2z-stt-benchmark >/dev/null 2>&1 || true' EXIT INT TERM
sleep 5
echo "MCP app during: $(health 40)"
wait "$test_pid"
