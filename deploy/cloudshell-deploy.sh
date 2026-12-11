#!/usr/bin/env bash
# One-command A2Z MCP deploy from Google Cloud Shell (no Docker Desktop or local gcloud needed).
# Usage (in Cloud Shell, with the repo ZIP uploaded to ~):
#   bash deploy/cloudshell-deploy.sh            # from an unzipped repo folder
#   bash cloudshell-deploy.sh ~/a2zmcpv1-main.zip
# Env overrides: PROJECT, INSTANCE (a2z-mcp), ZONE (us-west1-b), REMOTE_DIR (/home/ubuntu/a2z-mcp),
#   SSH_EXTRA (extra gcloud compute ssh flags, CI uses --ssh-key-expire-after=1h). Also used by .github/workflows/deploy-vm.yml.
# Ships trusted images over IAP and rolls back automatically if the release is unhealthy.
set -Eeuo pipefail
trap 'echo "Deployment failed at line $LINENO." >&2' ERR

INSTANCE="${INSTANCE:-a2z-mcp}"; ZONE="${ZONE:-us-west1-b}"; REMOTE_DIR="${REMOTE_DIR:-/home/ubuntu/a2z-mcp}"

# 1. Source: a ZIP argument or the repo this script sits in.
if [ -n "${1:-}" ]; then
  WORK="$HOME/a2zbuild-$(date +%s)"; mkdir -p "$WORK"; unzip -q "$1" -d "$WORK"
  SRC="$(dirname "$(find "$WORK" -maxdepth 3 -name Dockerfile | sed -n '1p')")"
else
  SRC="$(cd "$(dirname "$0")/.." && pwd)"
fi
[ -f "$SRC/Dockerfile" ] || { echo "No Dockerfile found in $SRC"; exit 1; }
cd "$SRC"; echo "Source: $SRC"
if [[ ${GITHUB_ACTIONS:-} == true ]]; then
  [[ ${GITHUB_REPOSITORY:-} == jrjpickar/a2zmcpv1 && ${GITHUB_REF:-} == refs/heads/main &&
    $(git rev-parse HEAD) == "${GITHUB_SHA:-}" ]] || { echo 'Untrusted deployment source.' >&2; exit 1; }
fi

# 2. Project: env, gcloud config, else the project that owns $INSTANCE.
PROJECT="${PROJECT:-$(gcloud config get-value project 2>/dev/null || true)}"
if [ -z "$PROJECT" ] || [ "$PROJECT" = "(unset)" ]; then
  for p in $(gcloud projects list --format='value(projectId)'); do
    if gcloud compute instances describe "$INSTANCE" --zone "$ZONE" --project "$p" --format='value(name)' >/dev/null 2>&1; then PROJECT="$p"; break; fi
  done
fi
[ -n "$PROJECT" ] || { echo "Could not find project with $INSTANCE"; exit 1; }
echo "Project: $PROJECT  VM: $INSTANCE ($ZONE)  Dir: $REMOTE_DIR"
[[ $REMOTE_DIR =~ ^/[A-Za-z0-9_./-]+$ && $REMOTE_DIR != *..* ]] || { echo 'Invalid VM deployment path.' >&2; exit 1; }
TEMP="$(mktemp -d)"
trap 'rm -rf -- "$TEMP"' EXIT
SSH_FLAGS=()
if [[ -n ${A2Z_SSH_KEY:-} ]]; then SSH_FLAGS+=(--ssh-key-file="$A2Z_SSH_KEY"); fi
if [[ -n ${A2Z_VM_SSH_HOST_KEY:-} ]]; then
  [[ $A2Z_VM_SSH_HOST_KEY =~ ^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa)\ [A-Za-z0-9+/=]+$ ]] || { echo 'Invalid VM host public key.' >&2; exit 1; }
  VM_ID=$(gcloud compute instances describe "$INSTANCE" --zone "$ZONE" --project "$PROJECT" --format='value(id)')
  [[ $VM_ID =~ ^[0-9]+$ ]]
  printf 'compute.%s,a2z-vm %s\n' "$VM_ID" "$A2Z_VM_SSH_HOST_KEY" >"$TEMP/known_hosts"
  if [[ ${CI:-} == true ]]; then
    install -d -m 0700 "$HOME/.ssh"
    install -m 0600 "$TEMP/known_hosts" "$HOME/.ssh/google_compute_known_hosts"
  fi
  SSH_FLAGS+=(--strict-host-key-checking=yes --ssh-flag="-oHostKeyAlias=a2z-vm" --ssh-flag="-oUserKnownHostsFile=$TEMP/known_hosts")
elif [[ ${CI:-} == true ]]; then
  echo 'Configure the pinned VM host public key before deploying from CI.' >&2; exit 1
fi
G() { gcloud compute ssh "ubuntu@$INSTANCE" --zone "$ZONE" --project "$PROJECT" --tunnel-through-iap --quiet "${SSH_FLAGS[@]}" ${SSH_EXTRA:-} --command "$1"; }

# Build the application and credential-free runner base from the same trusted source.
docker buildx build --load --platform linux/amd64 -t a2z-mcp:latest .
docker buildx build --load --platform linux/amd64 --target sandbox -t a2z-dev-sandbox:trusted .
APP=$(docker image inspect -f '{{.Id}}' a2z-mcp:latest)
SANDBOX=$(docker image inspect -f '{{.Id}}' a2z-dev-sandbox:trusted)
[[ $APP =~ ^sha256:[a-f0-9]{64}$ && $SANDBOX =~ ^sha256:[a-f0-9]{64}$ ]]
docker save a2z-mcp:latest a2z-dev-sandbox:trusted | gzip -1 >"$TEMP/images.tar.gz"
cp -- docker-compose.yml deploy/{vm-release.sh,install-dev-sandbox.sh,dev-sandbox.py,a2z-dev-sandbox.service,a2z-dev-sandbox.socket} "$TEMP/"
cp -r -- deploy/searxng "$TEMP/"
if ! git rev-parse HEAD >"$TEMP/commit" 2>/dev/null; then printf 'unknown\n' >"$TEMP/commit"; fi
BOOTSTRAP=$(cat <<'REMOTE'
set -euo pipefail
release=$(mktemp -d)
trap 'rm -rf -- "$release"' EXIT
tar -xf - -C "$release" --no-same-owner --no-same-permissions
bash "$release/vm-release.sh" "$release" "$1" "$2" "$3"
REMOTE
)
printf -v REMOTE_COMMAND 'sudo bash -c %q -- %q %q %q' "$BOOTSTRAP" "$REMOTE_DIR" "$APP" "$SANDBOX"
tar -C "$TEMP" -cf - docker-compose.yml vm-release.sh install-dev-sandbox.sh dev-sandbox.py a2z-dev-sandbox.service a2z-dev-sandbox.socket searxng images.tar.gz commit |
  G "$REMOTE_COMMAND"
