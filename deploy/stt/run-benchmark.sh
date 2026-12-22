#!/bin/sh
# Runs inside the test container: unit tests, start, warm, measure, stop.
set -eu
cd /app
STT_KEY=$(python -c 'import secrets; print(secrets.token_hex(24))')
export STT_KEY
python -m unittest -q test_service
python app.py &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT INT TERM
for attempt in $(seq 1 90); do
  kill -0 "$pid" 2>/dev/null || { echo 'The speech service stopped while warming up.' >&2; exit 1; }
  python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8890/health', timeout=1)" 2>/dev/null && break
  [ "$attempt" = 90 ] && { echo 'Warm-up did not finish.' >&2; exit 1; }
  sleep 1
done
python benchmark.py /samples
