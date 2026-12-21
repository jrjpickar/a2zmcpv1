#!/usr/bin/env bash
# Back up the VM volume while the app is stopped; verify and restore into a new volume only.
set -Eeuo pipefail
trap 'rc=$?; echo "Backup operation failed at line $LINENO (exit $rc)." >&2' ERR
umask 077
command=${1:-}
archive=${2:-}
if [[ -z "$archive" ]]; then
  echo "Usage: $0 backup ARCHIVE.tar.gz | verify ARCHIVE.tar.gz | restore ARCHIVE.tar.gz NEW_VOLUME" >&2
  exit 2
fi
checksum() {
  if command -v sha256sum >/dev/null; then sha256sum < "$1" | awk '{print $1}';
  else shasum -a 256 < "$1" | awk '{print $1}'; fi
}
verify() {
  [[ -f "$archive" && -f "$archive.sha256" ]] || { echo 'Archive or checksum is missing.' >&2; exit 1; }
  [[ "$(checksum "$archive")" == "$(cat "$archive.sha256")" ]] || { echo 'Archive checksum mismatch.' >&2; exit 1; }
  tar -tzf "$archive" >/dev/null
  echo 'Backup archive and checksum verified.'
}
image=${A2Z_BACKUP_IMAGE:-a2z-mcp:latest}
case "$command" in
  backup)
    [[ ! -e "$archive" && ! -e "$archive.sha256" ]] || { echo 'Choose a new archive path.' >&2; exit 1; }
    [[ "$(docker inspect -f '{{.State.Running}}' a2z-mcp)" == false ]] || { echo 'Stop the app during an approved maintenance window before backing up.' >&2; exit 1; }
    volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' a2z-mcp)
    [[ -n "$volume" ]] || { echo 'The app data volume was not found.' >&2; exit 1; }
    pending=$(mktemp "${archive}.partial.XXXXXX")
    trap 'rm -f -- "$pending"' EXIT
    docker run --rm --network none --read-only --user 0:0 --cap-drop ALL --cap-add DAC_OVERRIDE \
      --security-opt no-new-privileges --mount "type=volume,src=$volume,dst=/data,readonly" "$image" tar -C /data -czf - . > "$pending"
    tar -tzf "$pending" >/dev/null
    mv -- "$pending" "$archive"
    checksum "$archive" > "$archive.sha256"
    verify
    ;;
  verify) verify ;;
  restore)
    verify
    volume=${3:-}
    [[ "$volume" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]+$ ]] || { echo 'Provide a new isolated volume name.' >&2; exit 2; }
    if docker volume inspect "$volume" >/dev/null 2>&1; then echo 'The requested volume already exists. Choose a new volume.' >&2; exit 1; fi
    docker volume create "$volume" >/dev/null
    docker run --rm -i --network none --read-only --user 0:0 --cap-drop ALL --cap-add DAC_OVERRIDE --cap-add CHOWN --cap-add FOWNER \
      --security-opt no-new-privileges --mount "type=volume,src=$volume,dst=/data" "$image" sh -c 'test -z "$(find /data -mindepth 1 -maxdepth 1 -print -quit)" && tar -C /data --numeric-owner -xzf -' < "$archive"
    echo "Restored into isolated volume $volume. Verify it before attaching it to an app."
    ;;
  *) echo 'Unknown backup command.' >&2; exit 2 ;;
esac
