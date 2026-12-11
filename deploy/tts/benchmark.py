"""Gate activation on uncached HTTP latency and real-time generation; exits nonzero on failure."""
import argparse
import io
import json
import math
import os
import time
import urllib.request
import wave

SHORT = [
    "Your crew is fully assigned today.",
    "That estimate is ready for review.",
    "Today the scheduled crew is assigned.",
    "The latest operating report is ready.",
    "The current cash balance is available.",
    "Your current proposal count is available.",
]
LONG = "This is a synthetic speech benchmark. Your current report is available, and the assigned crew is ready for dispatch."


def measure(url, text, key):
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    request = urllib.request.Request(url, data=json.dumps({"text": text, "voice": "am_michael"}).encode(), headers=headers)
    started = time.perf_counter()
    with urllib.request.urlopen(request, timeout=8) as response:
        audio = response.read()
        cached = response.headers.get("X-TTS-Cache") == "hit"
    elapsed = (time.perf_counter() - started) * 1000
    with wave.open(io.BytesIO(audio), "rb") as wav:
        if wav.getnchannels() != 1 or wav.getsampwidth() != 2 or wav.getframerate() != 24000:
            raise ValueError("Invalid speech format")
        duration = wav.getnframes() / wav.getframerate() * 1000
    if duration <= 100:
        raise ValueError("Speech is empty")
    return {"ms": round(elapsed), "audioMs": round(duration), "cached": cached, "realTimeFactor": round(elapsed / duration, 3)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:8880/")
    parser.add_argument("--max-p95-ms", type=float, default=750)
    args = parser.parse_args()
    rows = []
    try:
        for text in SHORT:
            rows.append(measure(args.url, text, os.environ.get("VOICE_TTS_KEY", "")))
        long = measure(args.url, LONG, os.environ.get("VOICE_TTS_KEY", ""))
    except Exception as error:
        print(json.dumps({"passed": False, "measurementError": type(error).__name__, "completedShort": rows}, indent=2))
        raise SystemExit(1)
    uncached = sorted(row["ms"] for row in rows if not row["cached"])
    p95 = uncached[math.ceil(len(uncached) * 0.95) - 1] if uncached else None
    passed = len(uncached) == len(SHORT) and p95 <= args.max_p95_ms and not long["cached"] and long["realTimeFactor"] < 1
    print(json.dumps({"passed": passed, "shortUncachedP95Ms": p95, "short": rows, "long": long,
        "note": "Run once after service warm-up; cached measurements cannot qualify activation."}, indent=2))
    raise SystemExit(0 if passed else 1)


if __name__ == "__main__":
    main()
