"""Local Kokoro text-to-speech service for Jose. POST / {"text": "...", "voice": "am_michael"} -> audio/wav.
Internal only: bind it to the Docker network, never publish the port. UNVERIFIED on the VM: benchmark first (see README.md)."""
import io, os, threading, wave
import numpy as np
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import Response
from kokoro_onnx import Kokoro
from pydantic import BaseModel, Field

MODEL = os.environ.get("TTS_MODEL", "/models/kokoro-v1.0.int8.onnx")
VOICES = os.environ.get("TTS_VOICES", "/models/voices-v1.0.bin")
DEFAULT_VOICE = os.environ.get("TTS_VOICE", "am_michael")
KEY = os.environ.get("TTS_KEY", "")
try:
    SPEED = min(2.0, max(0.5, float(os.environ.get("TTS_SPEED", "1.25"))))  # Kokoro speech rate, 1.0 = normal
except ValueError:
    SPEED = 1.25

app = FastAPI()
kokoro = Kokoro(MODEL, VOICES)
lock = threading.Lock()  # one synthesis at a time keeps memory flat on a small box
kokoro.create("Ready.", voice=DEFAULT_VOICE, lang="en-us")  # warm the model so the first real piece is not slow


class Speak(BaseModel):
    text: str = Field(min_length=1, max_length=1200)
    voice: str = Field(default=DEFAULT_VOICE, pattern=r"^[a-z]{2}_[a-z]+$")


@app.get("/health")
def health():
    return {"ok": True}


@app.post("/")
def speak(body: Speak, authorization: str = Header(default="")):
    if KEY and authorization != "Bearer " + KEY:
        raise HTTPException(401, "Unauthorized")
    with lock:
        samples, rate = kokoro.create(body.text, voice=body.voice, speed=SPEED, lang="en-us")
    pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
    out = io.BytesIO()
    with wave.open(out, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(pcm.tobytes())
    return Response(out.getvalue(), media_type="audio/wav")
