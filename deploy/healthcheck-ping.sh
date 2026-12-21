#!/usr/bin/env bash
# Installed as /usr/local/bin/a2z-healthcheck. Run every 5 minutes by a2z-healthcheck.timer.
# Checks local liveness and readiness. HTTP 200 pings HC_PING_URL. Anything else pings HC_PING_URL/fail.
# HC_PING_URL comes from the repo .env (EnvironmentFile in the unit) and is never printed.
set -Euo pipefail
# Never die silently: print the failing line and command.
trap 'rc=$?; echo "NOTE: ${BASH_SOURCE[0]##*/} line $LINENO: $BASH_COMMAND (exit $rc), continuing" >&2' ERR
# DNS: if the Global Current DNS Server is not a nat64.net resolver (for example the Cloudflare backup after an outage,
# or 169.254.169.254), restart resolved so it starts again from nat64.net. If nat64.net is still down, it moves to
# the backup again within seconds.
NAT64_DNS="2a01:4f9:c010:3f02::1 2a00:1098:2c::1 2a01:4f8:c2c:123f::1"
resolver=$(resolvectl status 2>/dev/null || true)
current=$(awk '/^Global/ {g = 1} g && /Current DNS Server:/ {print $NF; exit}' <<<"$resolver")
if [ -n "$current" ] && [[ " $NAT64_DNS " != *" $current "* ]]; then
  systemctl restart systemd-resolved && echo "DNS was on $current, not nat64.net. Restarted resolved."
fi
code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 http://127.0.0.1:8080/health || true)   # 000 when down
if [[ $code == 200 ]]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 http://127.0.0.1:8080/ready || true)
fi
case "${HC_PING_URL:-}" in
  https://hc-ping.com/?*) ;;
  "") echo "health HTTP $code. HC_PING_URL is not set in .env, so nothing was sent."; exit 0;;
  *) echo "health HTTP $code. HC_PING_URL must start with https://hc-ping.com/"; exit 1;;
esac
URL="${HC_PING_URL%/}"
meminfo="${MEMINFO_PATH:-/proc/meminfo}"
threshold="${MEM_ALERT_PCT:-85}"
state="${MEM_ALERT_STATE_DIR:-.deploy-state}"
if [[ ! $threshold =~ ^([1-9][0-9]?|100)$ ]]; then echo 'Invalid MEM_ALERT_PCT.' >&2; exit 1; fi

if [[ -r $meminfo ]]; then
  read -r used swap < <(awk '
    /^MemTotal:/ { total=$2 }
    /^MemAvailable:/ { available=$2; measured=1 }
    /^SwapTotal:/ { swap=$2 }
    /^SwapFree:/ { free=$2 }
    END { if (total && measured) printf "%d %d\n", 100*(total-available)/total, swap-free; else print "-1 0" }
  ' "$meminfo")
  if (( used >= 0 )); then
    mkdir -p -- "$state"
    count=0
    if [[ -f $state/mem-high ]]; then read -r count < "$state/mem-high" || count=0; fi
    [[ $count =~ ^[0-3]$ ]] || count=0
    if (( used >= threshold )); then
      if (( count < 3 )); then
        next=$((count + 1))
        if (( next == 3 )); then
          containers=$(docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | sort -hr -k2,2 | sed -n '1,5p' || true)
          curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "$(printf 'VM memory %s%%, swap used %s KiB\n%s' "$used" "$swap" "$containers")" "$URL/fail"
        fi
        printf '%d\n' "$next" > "$state/mem-high"
      fi
      if [[ $code == 200 ]] && (( count >= 2 )); then exit 0; fi
    elif (( count > 0 )); then
      if (( count == 3 )) && [[ $code == 200 ]]; then
        curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "VM memory recovered to $used%" "$URL"
        printf '0\n' > "$state/mem-high"
        exit 0
      fi
      printf '0\n' > "$state/mem-high"
    fi
  fi
fi
if [ "$code" = 200 ]; then
  curl -fsS -m 10 --retry 3 -o /dev/null "$URL" && echo "health HTTP 200, success ping sent" || { echo "health HTTP 200, success ping failed"; exit 1; }
else
  curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "local liveness or readiness returned HTTP $code" "$URL/fail" && echo "health HTTP $code, fail ping sent" || { echo "health HTTP $code, fail ping failed"; exit 1; }
fi
