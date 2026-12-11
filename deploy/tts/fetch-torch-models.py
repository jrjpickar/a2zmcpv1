"""Install verified official Kokoro CPU assets for the local Mac runtime."""
import hashlib
import os
from pathlib import Path
import sys
import urllib.request

FILES = {
    "config.json": ("config.json", "5abb01e2403b072bf03d04fde160443e209d7a0dad49a423be15196b9b43c17f"),
    "kokoro-v1_0.pth": ("kokoro-v1_0.pth", "496dba118d1a58f5f3db2efc88dbdc216e0483fc89fe6e47ee1f2c53f18ad1e4"),
    "am_michael.pt": ("voices/am_michael.pt", "9a443b79a4b22489a5b0ab7c651a0bcd1a30bef675c28333f06971abbd47bd37"),
}


def install(root):
    root.mkdir(parents=True, exist_ok=True)
    for name, (remote, expected) in FILES.items():
        path = root / name
        if path.exists() and hashlib.sha256(path.read_bytes()).hexdigest() == expected:
            print(name + " verified", flush=True)
            continue
        partial = root / (name + ".part")
        try:
            request = urllib.request.Request("https://huggingface.co/hexgrad/Kokoro-82M/resolve/main/" + remote, headers={"User-Agent": "a2z-local-kokoro"})
            digest = hashlib.sha256()
            with urllib.request.urlopen(request, timeout=60) as response, partial.open("wb") as output:
                while chunk := response.read(1024 * 1024):
                    digest.update(chunk)
                    output.write(chunk)
            if digest.hexdigest() != expected:
                raise ValueError("Model checksum mismatch: " + name)
            os.replace(partial, path)
        finally:
            partial.unlink(missing_ok=True)
        print(name + " installed and verified", flush=True)


if __name__ == "__main__":
    install(Path(sys.argv[1]))
