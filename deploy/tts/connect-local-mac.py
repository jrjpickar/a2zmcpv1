"""Keep an encrypted reverse Unix-socket link to the existing VM. No public speech port."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import subprocess
import time
import urllib.request

SOCKET = "/run/a2z-voice/native.sock"
PREPARE = '''import os,stat
from pathlib import Path
p=Path("/run/a2z-voice/native.sock")
if not p.parent.is_dir() or p.parent.stat().st_uid != os.getuid():
 raise SystemExit("Run the approved VM private-link preparation first.")
if p.is_symlink(): raise SystemExit("Refusing a symlink at the speech socket.")
if p.exists():
 s=p.stat()
 if not stat.S_ISSOCK(s.st_mode) or s.st_uid != os.getuid(): raise SystemExit("Unexpected private socket owner or file type.")
 p.unlink()
'''


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--runtime", type=Path, default=Path.home() / ".local/share/a2z-jose-voice")
    parser.add_argument("--port", type=int, default=8880)
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535:
        raise SystemExit("Invalid local speech port")
    gcloud = shutil.which("gcloud") or str(Path.home() / "google-cloud-sdk/bin/gcloud")
    if not Path(gcloud).is_file():
        raise SystemExit("Google Cloud CLI is required for the private link")
    args.runtime.mkdir(parents=True, exist_ok=True)
    with (args.runtime / "link.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("A private voice link is already running")
        base = [gcloud, "compute", "ssh", "a2z-mcp", "--project=a2z-mcp", "--zone=us-west1-b", "--tunnel-through-iap", "--quiet",
                "--ssh-flag=-oConnectTimeout=10", "--ssh-flag=-oExitOnForwardFailure=yes", "--ssh-flag=-oServerAliveInterval=15", "--ssh-flag=-oServerAliveCountMax=3"]
        process = None
        try:
            while True:
                try:
                    with urllib.request.urlopen("http://127.0.0.1:" + str(args.port) + "/health", timeout=2) as response:
                        health = json.load(response)
                        if not health.get("ok") or health.get("engine") != "kokoro" or health.get("backend") != "native-cpu":
                            raise OSError("Local model is not ready")
                    subprocess.run(base + ["--command=python3 -c " + shlex.quote(PREPARE)], check=True)
                    command = base + ["--ssh-flag=-R" + SOCKET + ":127.0.0.1:" + str(args.port),
                                      "--command=chmod 0660 " + SOCKET + " && exec sleep infinity"]
                    print("Connecting private voice link. Keep this process running.", flush=True)
                    process = subprocess.Popen(command, start_new_session=True)
                    process.wait()
                    process = None
                except (OSError, subprocess.CalledProcessError):
                    print("Local service or private link unavailable; retrying in five seconds.", flush=True)
                time.sleep(5)
        except KeyboardInterrupt:
            pass
        finally:
            if process is not None and process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()


if __name__ == "__main__":
    main()
