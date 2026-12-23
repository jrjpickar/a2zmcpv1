import asyncio
import base64
import hashlib
import hmac
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import wave
from pathlib import Path
from unittest.mock import patch
from contextlib import redirect_stdout

import numpy as np
from fastapi import HTTPException

from app import Gate, MAX_BODY, Speak, caller, create_app, valid_pass
from engine import SpeechEngine
import benchmark


class FakeModel:
    calls = 0

    def get_voices(self):
        return ["am_michael"]

    def create(self, text, **options):
        self.calls += 1
        return np.sin(np.arange(2400) * 0.1).astype(np.float32) * 0.2, 24000


class EngineTests(unittest.TestCase):
    def test_pcm_and_bounded_cache(self):
        model = FakeModel()
        engine = SpeechEngine(model=model)
        audio, cached = engine.synthesize("Test reply.", "am_michael")
        self.assertFalse(cached)
        with wave.open(io.BytesIO(audio), "rb") as wav:
            self.assertEqual((wav.getnchannels(), wav.getsampwidth(), wav.getframerate()), (1, 2, 24000))
        self.assertEqual(engine.synthesize(" Test   reply. ", "am_michael"), (audio, True))
        self.assertEqual(model.calls, 1)
        for n in range(40):
            engine.synthesize("Reply " + str(n), "am_michael")
        self.assertLessEqual(len(engine.cache), 32)
        self.assertLessEqual(engine.cache_bytes, 8 * 1024 * 1024)

    def test_invalid_inference_is_rejected(self):
        for data in [np.array([np.nan]), np.array([np.inf]), np.array([1.2]), np.array([]), np.zeros(1000)]:
            model = FakeModel()
            model.create = lambda *args, **kwargs: (data, 24000)
            with self.assertRaises(ValueError):
                SpeechEngine(model=model).synthesize("Test.", "am_michael")

    def test_model_padding_is_trimmed_with_speech_margins(self):
        model = FakeModel()
        speech = np.sin(np.arange(2400) * 0.1).astype(np.float32) * 0.2
        model.create = lambda *args, **kwargs: (np.concatenate([np.zeros(24000), speech, np.zeros(24000)]), 24000)
        audio, _ = SpeechEngine(model=model).synthesize("Test.", "am_michael")
        with wave.open(io.BytesIO(audio), "rb") as wav:
            self.assertGreaterEqual(wav.getnframes(), 2400)
            self.assertLessEqual(wav.getnframes(), 2400 + 480 + 1920)


class BenchmarkTests(unittest.TestCase):
    def test_gate_rejects_cached_or_slow_samples(self):
        for cached, ms, expected in [(True, 1, 1), (False, 751, 1), (False, 200, 0)]:
            row = {"cached": cached, "ms": ms, "audioMs": 1000, "realTimeFactor": ms / 1000}
            long = {"cached": False, "ms": 500, "audioMs": 2000, "realTimeFactor": 0.25}
            with patch("sys.argv", ["benchmark.py"]), patch.object(benchmark, "measure", side_effect=[dict(row) for _ in benchmark.SHORT] + [long]), redirect_stdout(io.StringIO()):
                with self.assertRaises(SystemExit) as result:
                    benchmark.main()
                self.assertEqual(result.exception.code, expected)

    def test_measurement_failure_cannot_qualify_activation(self):
        output = io.StringIO()
        with patch("sys.argv", ["benchmark.py"]), patch.object(benchmark, "measure", side_effect=TimeoutError), redirect_stdout(output):
            with self.assertRaises(SystemExit) as result:
                benchmark.main()
        self.assertEqual(result.exception.code, 1)
        self.assertIn('"passed": false', output.getvalue())
        self.assertIn('"measurementError": "TimeoutError"', output.getvalue())


class Request:
    disconnected = False

    async def is_disconnected(self):
        return self.disconnected


class BlockingEngine:
    voices = {"am_michael"}

    def __init__(self):
        self.started = threading.Event()
        self.release = threading.Event()
        self.calls = 0

    def warm(self):
        pass

    def synthesize(self, text, voice, speed=1.0):
        self.calls += 1
        self.started.set()
        if not self.release.wait(3):
            raise RuntimeError("Test inference not released")
        return b"test-audio", False


def endpoint(app, path, method):
    return next(route.endpoint for route in app.routes if route.path == path and method in route.methods)


SECRET = "s" * 40


def make_pass(ms, secret=SECRET):
    payload = str(int(time.time() * 1000) + ms) + ".nonce"
    digest = hmac.new(secret.encode(), ("a2z-tailnet-voice-v1." + payload).encode(), hashlib.sha256).digest()
    return payload + "." + base64.urlsafe_b64encode(digest).rstrip(b"=").decode()


class PassTests(unittest.TestCase):
    def test_only_a_current_signed_pass_is_valid(self):
        good = make_pass(60000)
        self.assertTrue(valid_pass(good, SECRET))
        self.assertFalse(valid_pass(good, ""))
        for bad in ["", "..", "x", make_pass(-1), make_pass(3600000), make_pass(60000, "o" * 40), good[:-1], "9" + good, good + "\u00e9"]:
            self.assertFalse(valid_pass(bad, SECRET), bad)


DEVICE_KEY = "d" * 64


def device_file(folder, *names):
    path = Path(folder) / "device-keys"
    path.write_text("".join(name + " " + hashlib.sha256((name + DEVICE_KEY).encode()).hexdigest() + "\n" for name in names))
    return str(path)


class DeviceTests(unittest.TestCase):
    def test_each_device_has_its_own_key_and_a_removed_one_is_refused_at_once(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"TTS_DEVICE_KEYS": device_file(folder, "andie", "office")}):
            self.assertEqual(caller("Bearer andie" + DEVICE_KEY), "device:andie")
            self.assertEqual(caller("Bearer office" + DEVICE_KEY), "device:office")
            for bad in ["", "Bearer ", "andie" + DEVICE_KEY, "Bearer other" + DEVICE_KEY, "Bearer " + "\u00e9" * 40,
                        "Bearer " + hashlib.sha256(("andie" + DEVICE_KEY).encode()).hexdigest()]:
                self.assertIsNone(caller(bad), bad)
            device_file(folder, "office")
            self.assertIsNone(caller("Bearer andie" + DEVICE_KEY))
            os.remove(os.environ["TTS_DEVICE_KEYS"])
            self.assertIsNone(caller("Bearer office" + DEVICE_KEY))

    def test_the_key_tool_writes_a_pairing_file_that_works_and_prints_no_key(self):
        tool = Path(__file__).with_name("device-key.py")
        if not tool.exists():
            self.skipTest("device-key.py is not in this image")
        with tempfile.TemporaryDirectory() as folder:
            env = {"PATH": os.environ["PATH"], "HOME": folder, "A2Z_VOICE_DIR": folder, "A2Z_VOICE_URL": "https://mac.tail1.ts.net"}

            def run(*args):
                return subprocess.run([sys.executable, str(tool), *args], env=env, capture_output=True, text=True)

            keys = {}
            for name in ["andie", "office"]:
                made = run("add", name)
                self.assertEqual(made.returncode, 0, made.stderr)
                file = Path(folder) / "devices" / name / "tailnet-voice.json"
                self.assertEqual(file.stat().st_mode & 0o777, 0o600)
                keys[name] = json.loads(file.read_text())["key"]
                self.assertNotIn(keys[name], made.stdout + made.stderr + (Path(folder) / "device-keys").read_text())
            self.assertEqual(run("list").stdout.split(), ["andie", "office"])
            with patch.dict(os.environ, {"TTS_DEVICE_KEYS": folder + "/device-keys"}):
                self.assertEqual(caller("Bearer " + keys["office"]), "device:office")
                self.assertEqual(run("remove", "office").returncode, 0)
                self.assertIsNone(caller("Bearer " + keys["office"]))
                self.assertEqual(caller("Bearer " + keys["andie"]), "device:andie")
            self.assertNotEqual(run("add", "../x").returncode, 0)
            self.assertNotEqual(run("add", "andie", "other").returncode, 0)
            self.assertEqual(run("add", "andie", "backup").returncode, 0)
            self.assertEqual([file.name for file in (Path(folder) / "devices" / "andie").iterdir()], ["tailnet-voice-mac.json"])


class GateTests(unittest.IsolatedAsyncioTestCase):
    async def status(self, method="POST", **headers):
        passed, sent = [], []

        async def inner(scope, receive, send):
            passed.append(True)

        async def send(message):
            sent.append(message)

        raw = [(name.replace("_", "-").encode(), value.encode()) for name, value in headers.items()]
        await Gate(inner)({"type": "http", "method": method, "headers": raw}, None, send)
        return 200 if passed else sent[0]["status"]

    async def test_public_large_and_unsized_requests_never_reach_the_service(self):
        self.assertEqual(await self.status(content_length="40"), 200)
        self.assertEqual(await self.status(content_length=str(MAX_BODY + 1)), 413)
        self.assertEqual(await self.status(), 411)
        self.assertEqual(await self.status(content_length="40", tailscale_funnel_request="?1"), 403)
        self.assertEqual(await self.status("GET", tailscale_funnel_request="?1"), 403)
        self.assertEqual(await self.status("GET"), 200)

    async def test_shared_over_tailscale_without_access_settings_is_closed(self):
        shared = {"content_length": "40", "x_forwarded_for": "100.64.0.9"}
        self.assertEqual(await self.status(**shared), 401)
        with patch.dict(os.environ, {"TTS_KEY": "test-key"}):
            self.assertEqual(await self.status(**shared), 200)


class ServiceTests(unittest.IsolatedAsyncioTestCase):
    async def test_pass_and_key_both_work_and_neither_is_refused(self):
        app = create_app(lambda: SpeechEngine(model=FakeModel()))
        async with app.router.lifespan_context(app):
            speak = endpoint(app, "/", "POST")
            with patch.dict(os.environ, {"TTS_KEY": "test-key", "TTS_PASS_SECRET": SECRET}):
                for token in ["test-key", make_pass(60000)]:
                    self.assertEqual((await speak(Speak(text="Ready."), Request(), authorization="Bearer " + token)).status_code, 200)
                for header in ["", "test-key", "Bearer ", "Bearer " + make_pass(-1), "Bearer " + SECRET]:
                    with self.assertRaises(HTTPException) as denied:
                        await speak(Speak(text="Ready."), Request(), authorization=header)
                    self.assertEqual(denied.exception.status_code, 401)

    async def test_ready_auth_and_input_validation(self):
        engine = SpeechEngine(model=FakeModel())
        app = create_app(lambda: engine)
        async with app.router.lifespan_context(app):
            self.assertEqual((await endpoint(app, "/health", "GET")()).status_code, 200)
            speak = endpoint(app, "/", "POST")
            with patch.dict(os.environ, {"TTS_KEY": "test-key"}):
                with self.assertRaises(HTTPException) as denied:
                    await speak(Speak(text="Ready."), Request(), authorization="Bearer wrong")
                self.assertEqual(denied.exception.status_code, 401)
                reply = await speak(Speak(text="Ready."), Request(), authorization="Bearer test-key")
                self.assertEqual(reply.media_type, "audio/wav")
                self.assertEqual(reply.headers["cache-control"], "no-store")
            for body in [Speak(text=" "), Speak(text="Ready.", voice="am_missing")]:
                with self.assertRaises(HTTPException) as invalid:
                    await speak(body, Request(), authorization="")
                self.assertEqual(invalid.exception.status_code, 422)

    async def test_queue_is_bounded_and_disconnected_work_does_not_run(self):
        engine = BlockingEngine()
        app = create_app(lambda: engine)
        async with app.router.lifespan_context(app):
            speak = endpoint(app, "/", "POST")
            first = asyncio.create_task(speak(Speak(text="First."), Request(), authorization=""))
            await asyncio.to_thread(engine.started.wait, 1)
            request = Request()
            second = asyncio.create_task(speak(Speak(text="Canceled."), request, authorization=""))
            third = asyncio.create_task(speak(Speak(text="Third."), Request(), authorization=""))
            await asyncio.sleep(0.02)
            with self.assertRaises(HTTPException) as busy:
                await speak(Speak(text="Fourth."), Request(), authorization="")
            self.assertEqual(busy.exception.status_code, 503)
            request.disconnected = True
            with self.assertRaises(HTTPException) as canceled:
                await second
            self.assertEqual(canceled.exception.status_code, 499)
            engine.release.set()
            await asyncio.gather(first, third)
            self.assertEqual(engine.calls, 2)
            self.assertEqual(app.state.pending, 0)

    async def test_one_device_cannot_take_every_place(self):
        engine = BlockingEngine()
        app = create_app(lambda: engine)
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"TTS_DEVICE_KEYS": device_file(folder, "andie", "office")}):
            async with app.router.lifespan_context(app):
                speak = endpoint(app, "/", "POST")

                def ask(name):
                    return speak(Speak(text="Hello."), Request(), authorization="Bearer " + name + DEVICE_KEY)

                jobs = [asyncio.create_task(ask("andie")) for _ in range(2)]
                await asyncio.to_thread(engine.started.wait, 1)
                with self.assertRaises(HTTPException) as busy:
                    await ask("andie")
                self.assertEqual(busy.exception.status_code, 503)
                jobs.append(asyncio.create_task(ask("office")))
                await asyncio.sleep(0.02)
                engine.release.set()
                self.assertEqual([reply.status_code for reply in await asyncio.gather(*jobs)], [200] * 3)
                self.assertEqual(app.state.by_device, {})

    async def test_health_names_the_voices_and_speed_is_used(self):
        model = FakeModel()
        app = create_app(lambda: SpeechEngine(model=model))
        async with app.router.lifespan_context(app):
            self.assertEqual(json.loads((await endpoint(app, "/health", "GET")()).body)["voices"], ["am_michael"])
            speak, calls = endpoint(app, "/", "POST"), model.calls
            for speed in [1.0, 1.2, 1.2]:
                await speak(Speak(text="New words.", speed=speed), Request(), authorization="")
            self.assertEqual(model.calls, calls + 2)
        for speed in [0.1, 5]:
            with self.assertRaises(ValueError):
                Speak(text="Hi.", speed=speed)

    async def test_cancellation_keeps_lock_until_native_inference_finishes(self):
        engine = BlockingEngine()
        app = create_app(lambda: engine)
        async with app.router.lifespan_context(app):
            speak = endpoint(app, "/", "POST")
            first = asyncio.create_task(speak(Speak(text="First."), Request(), authorization=""))
            await asyncio.to_thread(engine.started.wait, 1)
            first.cancel()
            await asyncio.sleep(0.02)
            self.assertTrue(app.state.lock.locked())
            engine.release.set()
            with self.assertRaises(asyncio.CancelledError):
                await first
            self.assertFalse(app.state.lock.locked())
            self.assertEqual(app.state.pending, 0)


if __name__ == "__main__":
    unittest.main()
