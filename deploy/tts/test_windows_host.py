import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("windows_host", Path(__file__).with_name("windows-host.py"))
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
SHARED = "https://pc.tail1.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:8880\n"


class HostTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        (self.root / "Microsoft/Windows/Start Menu/Programs/Startup").mkdir(parents=True)
        self.calls, self.serve, self.config, self.funnel, self.started = [], "No serve config", {}, "", []
        for change in [patch.object(host, "ROOT", self.root), patch.dict(os.environ, {"APPDATA": folder.name}), patch.object(host, "tailscale", self.tailscale),
                       patch.object(host, "healthy", lambda port=0: bool(self.started)), patch.object(host.subprocess, "Popen", lambda *args, **options: self.started.append(args))]:
            change.start()
            self.addCleanup(change.stop)

    def tailscale(self, *args):
        self.calls.append(args)
        if args[:2] == ("serve", "--bg"):
            self.serve = SHARED
        out = self.funnel if args[0] == "funnel" else self.serve if args == ("serve", "status") else json.dumps(self.config) if args == ("serve", "status", "--json") else ""
        return subprocess.CompletedProcess(args, 0, out, "")

    def quiet(self, action):
        with contextlib.redirect_stdout(io.StringIO()):
            return action()

    def speed(self, passed):
        (self.root / "speed.json").write_text(json.dumps({"passed": passed}))

    def refused(self):
        with self.assertRaises(SystemExit):
            self.quiet(host.share)
        self.assertFalse(host.startup_file().exists() or self.started or any("--bg" in call for call in self.calls))

    def test_nothing_is_shared_before_the_speed_test_passed(self):
        self.refused()
        self.speed(False)
        self.refused()

    def test_nothing_is_shared_with_funnel_on_or_over_another_share(self):
        self.speed(True)
        self.funnel = "https://pc.tail1.ts.net (Funnel on)"
        self.refused()
        self.funnel = ""
        for config in [{"TCP": {"443": {"HTTPS": True}}, "Web": {"pc.tail1.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}}}},
                       {"TCP": {"443": {"TCPForward": "127.0.0.1:22"}}}]:
            self.config = config
            self.refused()

    def test_shares_on_other_ports_and_this_voice_itself_are_no_obstacle(self):
        self.speed(True)
        self.config = {"TCP": {"2222": {"TCPForward": "127.0.0.1:22"}}}
        self.quiet(host.share)
        self.config = {"TCP": {"2222": {"TCPForward": "127.0.0.1:22"}, "443": {"HTTPS": True}}, "Web": {"pc.tail1.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:8880"}}}}}
        self.assertFalse(host.port_taken())

    def test_share_is_private_starts_at_sign_in_and_stop_undoes_it(self):
        self.speed(True)
        self.quiet(host.share)
        self.assertIn(("serve", "--bg", "--https=443", "http://127.0.0.1:8880"), self.calls)
        self.assertFalse(any(call[0] == "funnel" and call != ("funnel", "status") for call in self.calls))
        self.assertIn("pythonw.exe", host.startup_file().read_text())
        self.quiet(host.stop)
        self.assertIn(("serve", "--https=443", "off"), self.calls)
        self.assertTrue((self.root / "stop").exists() and not host.startup_file().exists())

    def test_the_service_always_needs_a_key(self):
        with patch.dict(os.environ, {"TTS_KEY": "left-over"}):
            env = host.service_env()
        self.assertEqual(env["TTS_DEVICE_KEYS"], str(self.root / "device-keys"))
        self.assertNotIn("TTS_KEY", env)

    def test_speed_verdict(self):
        def row(factor, cached=False):
            return {"ms": 1000, "cached": cached, "realTimeFactor": factor}
        self.assertTrue(host.verdict([row(1.1)] * 6, row(0.7))["passed"])
        for short, long in [([row(1.3)] * 6, row(0.7)), ([row(0.6)] * 6, row(1.1)), ([row(0.1, True)] * 6, row(0.7))]:
            self.assertFalse(host.verdict(short, long)["passed"])


if __name__ == "__main__":
    unittest.main()
