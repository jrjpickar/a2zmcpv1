"""Let one computer's Donut use this computer's voice over Tailscale. Run on each voice computer, Mac or Windows.

  python device-key.py add <name>           make a pairing file for that computer
  python device-key.py add <name> backup    the same, on a voice computer that is a backup for the main one
  python device-key.py remove <name>        refuse that computer from now on
  python device-key.py list                 names only

The service keeps only a hash of each key. The key itself is only in the pairing file, and is never printed.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys

ROOT = Path(os.environ.get("A2Z_VOICE_DIR") or Path.home() / ".local/share/a2z-jose-voice")
URL = r"https://([a-z0-9-]+)\.[a-z0-9-]+\.ts\.net"


def tailscale():
    return shutil.which("tailscale") or next((path for path in ["/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        r"C:\Program Files\Tailscale\tailscale.exe"] if os.path.exists(path)), "tailscale")


def private(path, text):
    """Replace a file in one step, readable by this user only."""
    fresh = path.with_name(path.name + ".new")
    fresh.unlink(missing_ok=True)
    with open(os.open(fresh, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="ascii", newline="\n") as file:
        file.write(text)
    os.replace(fresh, path)


def main(args):
    action, name, role = (args + ["", "", ""])[:3]
    if action not in ("add", "remove", "list") or role not in ("", "backup") or len(args) > 3:
        raise SystemExit(__doc__)
    if not ROOT.is_dir():
        raise SystemExit("Install the voice service first.")
    keys = ROOT / "device-keys"
    rows = [line.split() for line in keys.read_text(encoding="ascii").splitlines()] if keys.exists() else []
    if action == "list":
        print("\n".join(row[0] for row in rows if row))
        return
    if not re.fullmatch(r"[a-z0-9-]{1,40}", name):
        raise SystemExit("Give the computer a name: small letters, digits and dashes.")
    rows = [row for row in rows if len(row) == 2 and row[0] != name]
    folder = ROOT / "devices" / name
    key = host = None
    if action == "add":
        url = os.environ.get("A2Z_VOICE_URL") or ""
        if not url:
            shared = subprocess.run([tailscale(), "serve", "status"], capture_output=True, text=True).stdout
            found = re.search(r"^" + URL + r"(?=\s|$)", shared, re.M)
            url = found.group(0) if found else ""
        host = re.fullmatch(URL, url)
        if not host:
            raise SystemExit("Share the voice over Tailscale first.")
        key = secrets.token_hex(32)
        rows.append([name, hashlib.sha256(key.encode()).hexdigest()])
    private(keys, "".join(" ".join(row) + "\n" for row in rows))
    for old in folder.glob("tailnet-voice*.json"):
        old.unlink()
    if action == "remove":
        print(name + " can no longer use this voice.")
        return
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Donut tries tailnet-voice.json first, then the files with a computer name.
    file = folder / ("tailnet-voice" + ("-" + host.group(1) if role == "backup" else "") + ".json")
    private(file, json.dumps({"url": url, "key": key}))
    print("Pairing file for " + name + ":\n" + str(file) + "\nNext steps: docs/TAILNET-VOICE.md")


if __name__ == "__main__":
    main(sys.argv[1:])
