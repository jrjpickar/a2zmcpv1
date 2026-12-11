"""Download the fixed public model release and verify bytes before installation."""
import hashlib
import os
from pathlib import Path
import sys
import urllib.request

FILES = {
    "kokoro-v1.0.int8.onnx": "6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb",
    "voices-v1.0.bin": "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
}
BASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"


def install(root):
    root.mkdir(parents=True, exist_ok=True)
    for name, expected in FILES.items():
        target = root / name
        if target.exists() and hashlib.sha256(target.read_bytes()).hexdigest() == expected:
            print(name + " verified", flush=True)
            continue
        partial = root / (name + ".part")
        try:
            request = urllib.request.Request(BASE + name, headers={"User-Agent": "a2z-native-kokoro"})
            digest = hashlib.sha256()
            with urllib.request.urlopen(request, timeout=60) as response, partial.open("wb") as output:
                while chunk := response.read(1024 * 1024):
                    digest.update(chunk)
                    output.write(chunk)
            if digest.hexdigest() != expected:
                raise ValueError("Model checksum mismatch: " + name)
            os.replace(partial, target)
            target.chmod(0o644)
            print(name + " installed and verified", flush=True)
        finally:
            partial.unlink(missing_ok=True)


if __name__ == "__main__":
    install(Path(sys.argv[1] if len(sys.argv) > 1 else "models"))
