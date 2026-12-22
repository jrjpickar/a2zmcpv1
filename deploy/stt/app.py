"""Private speech-to-text service: one warmed CPU model, one job at a time, short queue. No audio or transcript is logged or saved.

Standard library HTTP on purpose: a small surface, and uploads never touch a temporary file.
"""
import hmac
import json
import os
import re
import select
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SAMPLE_RATE = 16000
MIN_SECONDS, MAX_SECONDS = 0.1, 12.0  # the call page sends at most 12 s
MAX_BODY = 44 + int(SAMPLE_RATE * 2 * MAX_SECONDS) + 4096  # the longest WAV plus the form fields
MAX_PENDING = 3  # one running, two waiting
QUEUE_WAIT_SECONDS = 1.0  # Netlify moves to the next choice after a few seconds, so a longer wait is wasted
READ_SECONDS = 5.0
MAX_CONNECTIONS = 16
PATH = "/v1/audio/transcriptions"


class Refused(Exception):
    def __init__(self, status, message, headers=None):
        super().__init__(message)
        self.status, self.message, self.headers = status, message, headers or {}


def form_file(content_type, body):
    """The one 'file' part of a multipart form. Other fields (model, response_format) are ignored."""
    match = re.search(r'boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))', content_type or "")
    if not (content_type or "").lower().startswith("multipart/form-data") or not match:
        raise Refused(415, "Expected an audio form")
    boundary = b"--" + (match[1] or match[2]).encode("latin-1", "replace")
    found = None
    for part in (b"\r\n" + body).split(b"\r\n" + boundary)[1:]:
        if part.startswith(b"--"):
            break
        head, separator, value = part.partition(b"\r\n\r\n")
        if separator and re.search(rb'(?im)^content-disposition:[^\r\n]*[; ]name="file"', head):
            if found is not None:
                raise Refused(400, "Expected one audio file")
            found = value
    else:
        raise Refused(400, "The audio form is incomplete")
    if found is None:
        raise Refused(400, "Expected one audio file")
    return found


def pcm_of(wav):
    """Samples from a plain 16 kHz mono 16-bit WAV. Every other format, and any size mismatch, is refused."""
    number = lambda at, size: int.from_bytes(wav[at:at + size], "little")
    if (len(wav) < 44 or wav[:4] != b"RIFF" or number(4, 4) != len(wav) - 8 or wav[8:16] != b"WAVEfmt " or number(16, 4) != 16
            or number(20, 2) != 1 or number(22, 2) != 1 or number(24, 4) != SAMPLE_RATE or number(28, 4) != SAMPLE_RATE * 2
            or number(32, 2) != 2 or number(34, 2) != 16 or wav[36:40] != b"data" or number(40, 4) != len(wav) - 44 or len(wav) % 2):
        raise Refused(400, "Expected 16 kHz mono PCM audio")
    seconds = (len(wav) - 44) / 2 / SAMPLE_RATE
    if seconds > MAX_SECONDS:
        raise Refused(413, "Audio is too long")
    if seconds < MIN_SECONDS:
        raise Refused(400, "Audio is too short")
    return wav[44:]


class Service(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 16

    def __init__(self, address, engine, key):
        if len(key or "") < 32:
            raise SystemExit("Set STT_KEY to a private value of at least 32 characters.")
        self.engine, self.expected = engine, ("Bearer " + key).encode()
        self.ready = False
        self.job, self.count, self.pending = threading.Lock(), threading.Lock(), 0
        self.slots = threading.BoundedSemaphore(MAX_CONNECTIONS)
        super().__init__(address, Handler)

    def warm(self):
        try:
            self.engine.warm()
        except BaseException as error:  # stop, so Docker restarts the service. The type only.
            print("Warm-up failed: " + type(error).__name__, flush=True)
            os._exit(1)
        self.ready = True

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            return self.shutdown_request(request)
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

    def handle_error(self, request, client_address):
        pass  # a dropped connection. The default prints addresses and a trace.

    def enter(self):
        with self.count:
            if self.pending >= MAX_PENDING:
                raise Refused(503, "Speech is busy", {"Retry-After": "1"})
            self.pending += 1

    def leave(self):
        with self.count:
            self.pending -= 1


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version, sys_version = "a2z-stt", ""
    timeout = READ_SECONDS

    def log_message(self, *args):
        pass

    def reply(self, status, value, headers=None):
        body = json.dumps(value).encode()
        self.send_response(status)
        for name, text in {"Content-Type": "application/json", "Content-Length": str(len(body)), "Cache-Control": "no-store", **(headers or {})}.items():
            self.send_header(name, text)
        # One request per connection: no unread bytes can be taken for a next request, and the tunnel never reuses one that is closing.
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != "/health":
            return self.reply(404, {"error": "Not found"})
        ready = self.server.ready
        self.reply(200 if ready else 503, {"ok": ready, "engine": "whisper", "backend": "cpu"})

    def do_POST(self):
        self.unread = 0
        try:
            text, ms = self.transcribe()
            self.reply(200, {"text": text}, {"X-STT-Ms": str(ms)})
        except Refused as error:
            self.drain()
            self.reply(error.status, {"error": error.message}, error.headers)
        except (TimeoutError, ConnectionError):
            self.close_connection = True
        except Exception as error:  # the type only: a message could hold caller words
            print("Transcription failed: " + type(error).__name__, flush=True)
            self.reply(502, {"error": "Transcription failed"})

    def transcribe(self):
        server = self.server
        length = self.headers.get("Content-Length", "")
        valid = length.isascii() and length.isdigit() and len(length) < 10 and not self.headers.get("Transfer-Encoding")
        self.unread = int(length) if valid and int(length) <= MAX_BODY else 0
        if self.path != PATH:
            raise Refused(404, "Not found")
        if not hmac.compare_digest(self.headers.get("Authorization", "").encode("latin-1", "replace"), server.expected):
            raise Refused(401, "Unauthorized")
        if not server.ready:
            raise Refused(503, "Speech is warming up", {"Retry-After": "5"})
        if self.headers.get("Transfer-Encoding") or not length.isascii() or not length.isdigit():
            raise Refused(411, "Content-Length is required")
        if not valid or int(length) > MAX_BODY:
            raise Refused(413, "Audio is too large")
        started = time.monotonic()
        server.enter()
        try:
            pcm = pcm_of(form_file(self.headers.get("Content-Type"), self.read(int(length), started + READ_SECONDS)))
            if not server.job.acquire(timeout=QUEUE_WAIT_SECONDS):
                raise Refused(503, "Speech is busy", {"Retry-After": "1"})
            try:
                if self.gone():
                    raise ConnectionError
                text = server.engine.transcribe(pcm)
            finally:
                server.job.release()
            return text, round((time.monotonic() - started) * 1000)
        finally:
            server.leave()

    def read(self, length, deadline):
        chunks, left = [], length
        while left:
            chunk = self.rfile.read1(min(left, 65536)) if time.monotonic() < deadline else b""
            if not chunk:
                raise ConnectionError
            chunks.append(chunk)
            left -= len(chunk)
            self.unread = left
        return b"".join(chunks)

    def drain(self):
        """Drop the rest of a normal sized upload, so the caller gets the reason and not a broken connection."""
        try:
            if self.unread:
                self.connection.settimeout(1)
                self.read(self.unread, time.monotonic() + 1)
        except (OSError, ConnectionError):
            pass

    def gone(self):
        """True when the caller hung up while waiting, so the CPU is not spent on it."""
        try:
            return bool(select.select([self.connection], [], [], 0)[0]) and not self.connection.recv(1, socket.MSG_PEEK)
        except OSError:
            return True


def main():
    from engine import SpeechEngine
    server = Service(("0.0.0.0", int(os.environ.get("PORT", "8890"))), SpeechEngine(), os.environ.get("STT_KEY", ""))
    threading.Thread(target=server.warm, daemon=True).start()
    server.serve_forever()


if __name__ == "__main__":
    main()
