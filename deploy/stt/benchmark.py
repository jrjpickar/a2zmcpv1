"""Speed and accuracy gate for the running service. Exit 0 only when 5 second clips finish under 1.5 s at p95 and the key words are heard.

Samples: /samples/<name>.wav with /samples/<name>.txt. The text holds the words that must be heard, separated by |
"""
import json
import math
import os
from pathlib import Path
import re
import sys
import time
import urllib.request
import uuid

LIMIT_MS = 1500
ROUNDS = 5
BUDGET_SECONDS = 75
URL = os.environ.get("STT_URL", "http://127.0.0.1:8890/v1/audio/transcriptions")

plain = lambda text: re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


def form(wav):
    mark = uuid.uuid4().hex
    body = (f'--{mark}\r\nContent-Disposition: form-data; name="file"; filename="utterance.wav"\r\nContent-Type: audio/wav\r\n\r\n').encode() + wav + f"\r\n--{mark}--\r\n".encode()
    return body, "multipart/form-data; boundary=" + mark


def measure(wav):
    body, kind = form(wav)
    request = urllib.request.Request(URL, body, {"Content-Type": kind, "Authorization": "Bearer " + os.environ.get("STT_KEY", "")})
    started = time.perf_counter()
    with urllib.request.urlopen(request, timeout=20) as response:
        text = json.load(response)["text"]
    return (time.perf_counter() - started) * 1000, text


def judge(times, heard, wanted, samples):
    p95 = sorted(times)[math.ceil(len(times) * 0.95) - 1] if times else None
    share = heard / wanted if wanted else 0
    return {"clips": samples, "requests": len(times), "p50Ms": round(sorted(times)[len(times) // 2]) if times else None, "p95Ms": round(p95) if times else None,
            "keyWordsHeard": f"{heard}/{wanted}", "passed": bool(samples >= 4 and len(times) >= 20 and p95 <= LIMIT_MS and share >= 0.9)}


def main():
    folder = Path(sys.argv[1] if len(sys.argv) > 1 else "/samples")
    clips = [(path, [plain(word) for word in path.with_suffix(".txt").read_text().split("|")]) for path in sorted(folder.glob("*.wav"))]
    times, heard, wanted, started = [], 0, 0, time.monotonic()
    try:
        for turn in range(ROUNDS):
            for path, words in clips:
                if time.monotonic() - started > BUDGET_SECONDS:
                    break
                ms, text = measure(path.read_bytes())
                times.append(ms)
                if turn == 0:
                    found = [word for word in words if f" {word} " in f" {plain(text)} "]
                    heard, wanted = heard + len(found), wanted + len(words)
                    print(json.dumps({"clip": path.stem, "ms": round(ms), "missed": sorted(set(words) - set(found))}), flush=True)
        result = judge(times, heard, wanted, len(clips))
    except Exception as error:
        result = {"passed": False, "measurementError": type(error).__name__}
    print(json.dumps(result), flush=True)
    raise SystemExit(0 if result["passed"] else 1)


if __name__ == "__main__":
    main()
