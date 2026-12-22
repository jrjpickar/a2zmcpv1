"""Download one fixed public Whisper model (MIT) and verify every file before it is used."""
import hashlib
import os
from pathlib import Path
import sys
import urllib.request

SHARED = {"tokenizer.json": (2128466, "15d7bdf9ba25718ca2504eec6a8f02bc55af0a6a"), "vocabulary.txt": (422309, "ee695b8d3e3c10d488304e04468efec4ca27554a")}
# name: (repository commit, {file: (bytes, hash)}). A 64 character hash is SHA256. A 40 character hash is the Git blob id.
MODELS = {
    "tiny.en": ("0d3d19a32d3338f10357c0889762bd8d64bbdeba", {"model.bin": (75537502, "1a5afae06a4db91c975c9a9d78be5cc110ee4ea022ad57d55492e4550e936b2a"), "config.json": (2317, "4065bb3bed375b176d5465be117d2d202e210434"), **SHARED}),
    "base.en": ("3d3d5dee26484f91867d81cb899cfcf72b96be6c", {"model.bin": (145216508, "2a166925539a16005f14ff328359f9b9adb9dc4fb631bb3b227526862e93e2ef"), "config.json": (2227, "594369787efe617005d199b03739ee0ead7e3ab7"), **SHARED}),
    "small.en": ("d1d751a5f8271d482d14ca55d9e2deeebbae577f", {"model.bin": (483545366, "62b2a45b05ee59acb4a5341b33ee35e041395d378d418a18acfe4c9e768ee37a"), "config.json": (2657, "ced3fd5bbb3e9f7664658065d2d36164712cf1d5"), **SHARED}),
}


def verified(path, size, expected):
    if not path.exists() or path.stat().st_size != size:
        return False
    digest = hashlib.sha256() if len(expected) == 64 else hashlib.sha1(b"blob %d\0" % size)
    with path.open("rb") as file:
        while chunk := file.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest() == expected


def install(root, name):
    commit, files = MODELS[name]
    folder = root / name
    folder.mkdir(parents=True, exist_ok=True)
    for file, (size, expected) in files.items():
        target, partial = folder / file, folder / (file + ".part")
        if not verified(target, size, expected):
            try:
                request = urllib.request.Request(f"https://huggingface.co/Systran/faster-whisper-{name}/resolve/{commit}/{file}", headers={"User-Agent": "model-fetch"})
                with urllib.request.urlopen(request, timeout=60) as response, partial.open("wb") as output:
                    while chunk := response.read(1024 * 1024):
                        output.write(chunk)
                if not verified(partial, size, expected):
                    raise ValueError("Checksum mismatch: " + file)
                os.replace(partial, target)
                target.chmod(0o644)
            finally:
                partial.unlink(missing_ok=True)
        print(name + "/" + file + " verified", flush=True)


if __name__ == "__main__":
    install(Path(sys.argv[2] if len(sys.argv) > 2 else "models"), sys.argv[1] if len(sys.argv) > 1 else "base.en")
