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
MAX_PENDING = 3
MAX_PER_DEVICE = 2  # one device can never take every place
MAX_BODY = 8192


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


def device_for(token, path):
    """The device a key belongs to. The file has one "<name> <sha256 of the key>" line for each device (device-key.py).
    It is read on each request, so a removed device is refused at once."""
    if not path or not 32 <= len(token) <= 200:
        return None
    try:
        with open(path, encoding="ascii") as file:
            rows = [line.split() for line in file]
    except (OSError, UnicodeDecodeError):
        return None
    digest = hashlib.sha256(token.encode()).hexdigest()
    return next((row[0] for row in rows if len(row) == 2 and hmac.compare_digest(row[1], digest)), None)


def caller(authorization):
    """Who asks: "server", "call", "device:<name>", or "open" when no access is configured. None is refused."""
    key, secret, devices = (os.environ.get(name, "") for name in ("TTS_KEY", "TTS_PASS_SECRET", "TTS_DEVICE_KEYS"))
    if not key and not secret and not devices:
        return "open"
    token = authorization.removeprefix("Bearer ") if authorization.startswith("Bearer ") else ""
    if key and hmac.compare_digest(token.encode(), key.encode()):
        return "server"
    if valid_pass(token, secret):
        return "call"
    device = device_for(token, devices)
    return "device:" + device if device else None


class Gate:
    """Checks that need no body, so nothing large is read and nothing public gets through."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = {name.decode("latin-1").lower(): value.decode("latin-1") for name, value in scope["headers"]}
        post, size, refusal = scope["method"] == "POST", headers.get("content-length", ""), None
        if "tailscale-funnel-request" in headers:
            refusal = 403  # Funnel is the public internet. This service is for the tailnet only.
        elif post and not size.isdigit():
            refusal = 411
        elif post and int(size) > MAX_BODY:
            refusal = 413
        elif post and "x-forwarded-for" in headers and caller("") == "open":
            refusal = 401  # Shared over Tailscale with no access configured: closed, not open.
        if refusal:
            return await JSONResponse({"detail": "Refused"}, status_code=refusal)(scope, receive, send)
        await self.app(scope, receive, send)


class Speak(BaseModel):
    text: str = Field(min_length=1, max_length=1200)
    voice: str = Field(default=DEFAULT_VOICE, pattern=r"^[a-z]{2}_[a-z]+$")
    speed: float = Field(default=1.0, ge=0.7, le=1.3)


def create_app(engine_factory=None):
    @asynccontextmanager
    async def lifespan(app):
        app.state.ready = False
        app.state.pending = 0
        app.state.by_device = {}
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

    app.add_middleware(Gate)

    @app.get("/health")
    async def health():
        ready = getattr(app.state, "ready", False)
        return JSONResponse({"ok": ready, "engine": "kokoro", "backend": "native-cpu",
                             "voices": sorted(app.state.engine.voices) if ready else []}, status_code=200 if ready else 503)

    @app.post("/")
    async def speak(body: Speak, request: Request, authorization: str = Header(default="")):
        who = caller(authorization)
        if who is None:
            raise HTTPException(401, "Unauthorized")
        if not getattr(app.state, "ready", False):
            raise HTTPException(503, "Speech is warming up")
        if not body.text.strip():
            raise HTTPException(422, "Speech text is empty")
        if body.voice not in app.state.engine.voices:
            raise HTTPException(422, "Voice is unavailable")
        mine = app.state.by_device.get(who, 0) if who.startswith("device:") else 0
        # One extra place is only for live calls, so Donut computers can never crowd Jose out of a call.
        places = MAX_PENDING + 1 if who in ("server", "call") else MAX_PENDING
        if app.state.pending >= places or mine >= MAX_PER_DEVICE:
            raise HTTPException(503, "Speech is busy", headers={"Retry-After": "1"})
        app.state.pending += 1
        app.state.by_device[who] = app.state.by_device.get(who, 0) + 1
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
            task = asyncio.create_task(asyncio.to_thread(app.state.engine.synthesize, body.text, body.voice, body.speed))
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
            app.state.by_device[who] -= 1
            if not app.state.by_device[who]:
                del app.state.by_device[who]

    return app


app = create_app()
