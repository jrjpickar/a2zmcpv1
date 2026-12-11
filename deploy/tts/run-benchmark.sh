#!/bin/sh
set -eu
cd /app
python -m unittest -v test_service
uvicorn app:app --host 127.0.0.1 --port 8880 --workers 1 --no-access-log &
speech_pid=$!
trap 'kill "$speech_pid" 2>/dev/null || true' EXIT INT TERM
ready=0
for attempt in $(seq 1 180); do
  if ! kill -0 "$speech_pid" 2>/dev/null; then
    echo 'Speech service exited during warm-up.' >&2
    exit 1
  fi
  if python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8880/health', timeout=1)" 2>/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" != 1 ]; then
  echo 'Speech warm-up did not finish.' >&2
  exit 1
fi
python benchmark.py
