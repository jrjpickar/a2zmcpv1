#!/usr/bin/env bash
# Time the speech service. Usage: URL=http://a2z-tts:8880/ KEY=... ./bench.sh   (run from a container on the same network)
URL=${URL:-http://127.0.0.1:8880/}
for text in "On it." "Runway is four months. Burn is steady." "Runway is four months. Burn is steady, and cash is healthy. Revenue grew twelve percent last quarter, and the pipeline is up."; do
  words=$(wc -w <<<"$text")
  curl -s -o /dev/null -w "$words words: %{time_total}s total, first byte %{time_starttransfer}s\n" -X POST "$URL" \
    -H 'Content-Type: application/json' ${KEY:+-H "Authorization: Bearer $KEY"} \
    -d "{\"text\": \"$text\", \"voice\": \"am_michael\"}"
done
