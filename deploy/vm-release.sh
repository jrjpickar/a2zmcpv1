#!/usr/bin/env bash
# Trusted host release transaction. Receives a staged, authenticated release from the IAP updater.
set -Eeuo pipefail
umask 077
trap 'echo "VM release failed at line $LINENO." >&2' ERR
release=${1:?release directory}
destination=${2:?deployment directory}
expected=${3:?application image ID}
sandbox_expected=${4:?sandbox image ID}
[[ $expected =~ ^sha256:[a-f0-9]{64}$ && $sandbox_expected =~ ^sha256:[a-f0-9]{64}$ ]]
cd -- "$destination"
install -d -m 0755 .deploy-state
exec 9>"${A2Z_RELEASE_LOCK:-.deploy-state/lock}"
flock -w 30 9
previous=$(docker inspect -f '{{.Image}}' a2z-mcp 2>/dev/null || true)
previous_sandbox=$(docker image inspect -f '{{.Id}}' a2z-dev-sandbox:trusted 2>/dev/null || true)
backup=$(mktemp -d)
had_compose=false
if [[ -f docker-compose.yml ]]; then
  cp -p -- docker-compose.yml "$backup/"
  had_compose=true
fi
if [[ -d deploy/searxng ]]; then cp -a -- deploy/searxng "$backup/"; fi
changed=false
health() {
  local wanted=$1
  local endpoint=${2:-health}
  local attempts=${A2Z_HEALTH_ATTEMPTS:-45}
  for ((attempt=0; attempt<attempts; attempt++)); do
    if [[ $(docker inspect -f '{{.Image}}' a2z-mcp 2>/dev/null) == "$wanted" ]] &&
       curl --max-time 3 -fsS http://127.0.0.1:8080/$endpoint >/dev/null; then return 0; fi
    sleep "${A2Z_HEALTH_INTERVAL:-2}"
  done
  return 1
}
finish() {
  local rc=$?
  trap - EXIT
  if ((rc != 0)); then
    echo '{"event":"deployment_failed"}' >&2
    if $changed; then
      set +e
      if $had_compose; then cp -p -- "$backup/docker-compose.yml" docker-compose.yml; fi
      if [[ -d "$backup/searxng" ]]; then cp -a -- "$backup/searxng/." deploy/searxng/; fi
      if [[ $previous_sandbox =~ ^sha256:[a-f0-9]{64}$ ]]; then docker tag "$previous_sandbox" a2z-dev-sandbox:trusted; fi
      if [[ -n $previous ]]; then
        docker tag "$previous" a2z-mcp:latest && docker compose up -d --no-build &&
          health "$previous" && echo '{"event":"deployment_rolled_back"}' >&2
        if [[ $? != 0 ]]; then echo '{"event":"deployment_rollback_failed"}' >&2; fi
      else
        docker compose stop a2z-mcp
        echo '{"event":"deployment_rollback_no_previous_image"}' >&2
      fi
    fi
  fi
  rm -rf -- "$backup"
  exit "$rc"
}
trap finish EXIT

# Preserve the last running image even if loading a new one replaces the tag.
if [[ -n $previous ]]; then docker tag "$previous" a2z-mcp:rollback; fi
changed=true
gzip -dc -- "$release/images.tar.gz" | docker load
[[ $(docker image inspect -f '{{.Id}}' a2z-mcp:latest) == "$expected" ]]
[[ $(docker image inspect -f '{{.Id}}' a2z-dev-sandbox:trusted) == "$sandbox_expected" ]]
bash "$release/install-dev-sandbox.sh"
docker network inspect jarvis-search >/dev/null 2>&1 || docker network create --ipv6 jarvis-search
install -m 0644 -- "$release/docker-compose.yml" docker-compose.yml
install -d -m 0755 deploy/searxng
install -m 0644 -- "$release/searxng/settings.yml" deploy/searxng/settings.yml
docker compose up -d --no-build
health "$expected" ready
if [[ -f "$release/commit" ]]; then
  read -r commit < "$release/commit"
  if [[ $commit =~ ^[a-f0-9]{40}$ ]]; then
    printf '%s\n' "$commit" > .deploy-state/deployed
  fi
fi
echo '{"event":"deployment_healthy"}'
