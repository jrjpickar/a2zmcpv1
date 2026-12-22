"""Private native Kokoro service: one warmed CPU model, bounded queue, no transcript logs."""
import asyncio
import base64
import hashlib
import hmac
import os
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from engine import SpeechEngine

DEFAULT_VOICE = os.environ.get("TTS_VOICE", "am_michael")
QUEUE_WAIT_SECONDS = 3.0


PASS_MAX_MS = 20 * 60 * 1000


def valid_pass(value, secret):
    """A pass from the A2Z server: <expiry ms>.<nonce>.<signature>. It lets one call ask for speech and nothing else."""
    parts = value.split(".")
    if len(secret) < 32 or len(value) > 200 or len(parts) != 3 or not value.isascii() or not parts[0].isdigit():
        return False
    payload = parts[0] + "." + parts[1]
    digest = hmac.new(secret.encode(), ("a2z-tailnet-voice-v1." + payload).encode(), hashlib.sha256).digest()
    expected = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
    left = int(parts[0]) - time.time() * 1000
    return hmac.compare_digest(parts[2], expected) and 0 < left <= PASS_MAX_MS


def authorized(authorization):
    key, secret = os.environ.get("TTS_KEY", ""), os.environ.get("TTS_PASS_SECRET", "")
    if not key and not secret:
        return True
    token = authorization.removeprefix("Bearer ") if authorization.startswith("Bearer ") else ""
    return bool(key and hmac.compare_digest(token.encode(), key.encode())) or valid_pass(token, secret)


class Speak(BaseModel):
    text: str = Field(min_length=1, max_length=1200)
    voice: str = Field(default=DEFAULT_VOICE, pattern=r"^[a-z]{2}_[a-z]+$")


def create_app(engine_factory=None):
    @asynccontextmanager
    async def lifespan(app):
        app.state.ready = False
        app.state.pending = 0
        app.state.lock = asyncio.Lock()
        app.state.engine = await asyncio.to_thread(engine_factory or (lambda: SpeechEngine(voice=DEFAULT_VOICE)))
        await asyncio.to_thread(app.state.engine.warm)
        app.state.ready = True
        try:
            yield
        finally:
            app.state.ready = False

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    # Only the call page may read replies from a browser. The pass, not this, is what grants access.
    if origin := os.environ.get("TTS_ALLOW_ORIGIN", ""):
        app.add_middleware(CORSMiddleware, allow_origins=[origin], allow_methods=["GET", "POST"],
                           allow_headers=["Authorization", "Content-Type"], max_age=600)

    @app.get("/health")
    async def health():
        ready = getattr(app.state, "ready", False)
        return JSONResponse({"ok": ready, "engine": "kokoro", "backend": "native-cpu"}, status_code=200 if ready else 503)

    @app.post("/")
    async def speak(body: Speak, request: Request, authorization: str = Header(default="")):
        if not authorized(authorization):
            raise HTTPException(401, "Unauthorized")
        if not getattr(app.state, "ready", False):
            raise HTTPException(503, "Speech is warming up")
        if not body.text.strip():
            raise HTTPException(422, "Speech text is empty")
        if body.voice not in app.state.engine.voices:
            raise HTTPException(422, "Voice is unavailable")
        if app.state.pending >= 3:
            raise HTTPException(503, "Speech is busy", headers={"Retry-After": "1"})
        app.state.pending += 1
        locked = False
        started = time.perf_counter()
        try:
            deadline = started + QUEUE_WAIT_SECONDS
            while not locked:
                if await request.is_disconnected():
                    raise HTTPException(499, "Speech request canceled")
                remaining = deadline - time.perf_counter()
                if remaining <= 0:
                    raise HTTPException(503, "Speech is busy", headers={"Retry-After": "1"})
                try:
                    await asyncio.wait_for(app.state.lock.acquire(), timeout=min(0.05, remaining))
                    locked = True
                except TimeoutError:
                    pass
            if await request.is_disconnected():
                raise HTTPException(499, "Speech request canceled")
            task = asyncio.create_task(asyncio.to_thread(app.state.engine.synthesize, body.text, body.voice))
            try:
                audio, cached = await asyncio.shield(task)
            except asyncio.CancelledError:
                # Hold the lock until non-interruptible native inference actually finishes.
                try:
                    await task
                finally:
                    raise
            if await request.is_disconnected():
                raise HTTPException(499, "Speech request canceled")
            elapsed = round((time.perf_counter() - started) * 1000)
            return Response(audio, media_type="audio/wav", headers={"Cache-Control": "no-store", "X-TTS-Ms": str(elapsed), "X-TTS-Cache": "hit" if cached else "miss"})
        except ValueError:
            raise HTTPException(502, "Speech generation failed")
        finally:
            if locked:
                app.state.lock.release()
            app.state.pending -= 1

    return app


app = create_app()
