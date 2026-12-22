import contextlib
import http.client
import io
import json
import socket
import struct
import threading
import time
import unittest
from unittest.mock import patch

import app
import benchmark

KEY = "k" * 40


def wav(seconds=1.0, rate=16000, channels=1):
    data = b"\1\0" * int(rate * seconds) * channels
    return b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, channels, rate, rate * 2 * channels, 2 * channels, 16) + b"data" + struct.pack("<I", len(data)) + data


class Engine:
    def __init__(self):
        self.calls, self.running, self.most, self.text = 0, 0, 0, "Private caller words"
        self.go = threading.Event()
        self.go.set()

    def warm(self):
        pass

    def transcribe(self, pcm):
        self.calls += 1
        self.running += 1
        self.most = max(self.most, self.running)
        try:
            self.go.wait(5)
            if isinstance(self.text, Exception):
                raise self.text
            return self.text
        finally:
            self.running -= 1


class ServiceTests(unittest.TestCase):
    def setUp(self):
        self.engine = Engine()
        self.server = app.Service(("127.0.0.1", 0), self.engine, KEY)
        self.server.warm()
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()

    def tearDown(self):
        self.engine.go.set()
        self.server.shutdown()
        self.server.server_close()

    def connect(self):
        return http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=8)

    def send(self, audio=None, key=KEY, headers=None, body=None, path=app.PATH):
        made, kind = benchmark.form(wav() if audio is None else audio)
        connection = self.connect()
        try:
            connection.request("POST", path, made if body is None else body, {"Content-Type": kind, "Authorization": "Bearer " + key, **(headers or {})})
            response = connection.getresponse()
            return response.status, json.loads(response.read()), response
        finally:
            connection.close()

    def until(self, check):
        end = time.monotonic() + 3
        while not check():
            self.assertLess(time.monotonic(), end, "timed out")
            time.sleep(0.005)

    def test_transcribes_with_a_key_only(self):
        status, value, response = self.send()
        self.assertEqual((status, value), (200, {"text": "Private caller words"}))
        self.assertEqual(response.getheader("cache-control"), "no-store")
        for key in ["", "wrong", KEY + "x"]:
            self.assertEqual(self.send(key=key)[0], 401)
        self.assertEqual(self.engine.calls, 1)
        for weak in ["", None, "short"]:
            with self.assertRaises(SystemExit):
                app.Service(("127.0.0.1", 0), self.engine, weak)

    def test_bad_and_oversized_audio_is_refused_before_the_model(self):
        cut = wav()[:-2]
        cases = [(b"", 400), (b"junk" * 50, 400), (cut, 400), (wav(rate=8000), 400), (wav(channels=2), 400), (wav(0.05), 400), (wav(12.05), 413)]
        for audio, expected in cases:
            self.assertEqual(self.send(audio)[0], expected, len(audio))
        self.assertEqual(self.send(body=b"{}", headers={"Content-Type": "application/json"})[0], 415)
        made, kind = benchmark.form(wav())
        self.assertEqual(self.send(body=made[:-20], headers={"Content-Type": kind})[0], 400)
        self.assertEqual(self.send(wav(12.0))[0], 200)
        self.assertEqual(self.engine.calls, 1)
        self.assertEqual(self.server.pending, 0)

    def test_a_large_or_unknown_length_is_refused_without_reading_it(self):
        for extra, expected in [("Content-Length: 999999999", b"413"), ("Content-Length: -5", b"411"), ("Transfer-Encoding: chunked", b"411")]:
            with socket.create_connection(("127.0.0.1", self.server.server_port), 3) as raw:
                raw.sendall(f"POST {app.PATH} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {KEY}\r\n{extra}\r\n\r\n".encode())
                self.assertIn(expected, raw.recv(200).split(b"\r\n")[0])

    def test_one_job_at_a_time_and_a_full_queue_answers_503(self):
        self.engine.go.clear()
        results = []
        with patch.object(app, "QUEUE_WAIT_SECONDS", 4):
            threads = [threading.Thread(target=lambda: results.append(self.send()[0])) for _ in range(3)]
            for thread in threads:
                thread.start()
            self.until(lambda: self.server.pending == 3 and self.engine.running == 1)
            status, _, response = self.send()
            self.assertEqual((status, response.getheader("retry-after")), (503, "1"))
            self.engine.go.set()
            for thread in threads:
                thread.join(5)
        self.assertEqual((results, self.engine.most, self.server.pending), ([200] * 3, 1, 0))

    def test_a_short_wait_ends_in_503_and_a_caller_who_left_costs_nothing(self):
        self.engine.go.clear()
        first = threading.Thread(target=self.send)
        first.start()
        self.until(lambda: self.engine.running == 1)
        with patch.object(app, "QUEUE_WAIT_SECONDS", 0.05):
            self.assertEqual(self.send()[0], 503)
        with patch.object(app, "QUEUE_WAIT_SECONDS", 4):
            made, kind = benchmark.form(wav())
            left = self.connect()
            left.request("POST", app.PATH, made, {"Content-Type": kind, "Authorization": "Bearer " + KEY})
            self.until(lambda: self.server.pending == 2)
            left.close()
            time.sleep(0.05)
            self.engine.go.set()
            first.join(5)
            self.until(lambda: self.server.pending == 0)
        self.assertEqual(self.engine.calls, 1)

    def test_nothing_private_is_printed(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            self.send()
            self.engine.text = ValueError("Private caller words")
            self.assertEqual(self.send()[0], 502)
            self.send(b"junk")
        self.assertEqual(output.getvalue(), "Transcription failed: ValueError\n")

    def test_health_follows_readiness(self):
        def health():
            connection = self.connect()
            connection.request("GET", "/health")
            response = connection.getresponse()
            response.read()
            connection.close()
            return response.status
        self.assertEqual(health(), 200)
        self.server.ready = False
        self.assertEqual((health(), self.send()[0]), (503, 503))


class WarmTests(unittest.TestCase):
    def test_a_failed_warm_up_stops_the_service(self):
        engine = Engine()
        engine.warm = lambda: 1 / 0
        server = app.Service(("127.0.0.1", 0), engine, KEY)
        output = io.StringIO()
        with patch.object(app.os, "_exit", side_effect=SystemExit) as stop, contextlib.redirect_stdout(output), self.assertRaises(SystemExit):
            server.warm()
        server.server_close()
        stop.assert_called_once_with(1)
        self.assertEqual((server.ready, output.getvalue()), (False, "Warm-up failed: ZeroDivisionError\n"))


class GateTests(unittest.TestCase):
    def test_the_gate_needs_speed_words_and_enough_samples(self):
        self.assertTrue(benchmark.judge([1000] * 25, 14, 15, 5)["passed"])
        self.assertFalse(benchmark.judge([1000] * 20 + [1600] * 5, 15, 15, 5)["passed"])
        self.assertFalse(benchmark.judge([1000] * 25, 10, 15, 5)["passed"])
        self.assertFalse(benchmark.judge([1000] * 5, 15, 15, 5)["passed"])
        self.assertFalse(benchmark.judge([], 0, 0, 0)["passed"])


if __name__ == "__main__":
    unittest.main()
