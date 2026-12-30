"""Make a Windows computer a Kokoro voice computer for Donut. Python 3.12, no administrator rights for the install.

  py -3.12 windows-host.py install   install in this user's folder, then test the speed. Shares nothing.
  py -3.12 windows-host.py share     start it at sign-in and share it on the tailnet. Only after the speed test passed.
  py -3.12 windows-host.py status    what is running
  py -3.12 windows-host.py stop      stop sharing, stop the service, and do not start it at sign-in
"""
import json
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import sys
import time
import urllib.request

ROOT = Path(os.environ.get("A2Z_VOICE_DIR") or Path.home() / ".local/share/a2z-jose-voice")
WIN = os.name == "nt"
BIN = ROOT / "venv" / ("Scripts" if WIN else "bin")
PYTHON = BIN / ("python.exe" if WIN else "python")
SERVICE = ROOT / "service"
PORT, TEST_PORT = 8880, 8891
FILES = ["app.py", "engine.py", "torch_engine.py", "benchmark.py", "device-key.py", "windows-host.py"]
SPACY = "https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl"
HIDDEN = 0x08000000 if WIN else 0  # CREATE_NO_WINDOW


def startup_file():
    return Path(os.environ["APPDATA"]) / "Microsoft/Windows/Start Menu/Programs/Startup/A2Z Voice.cmd"


def tailscale(*args):
    path = shutil.which("tailscale") or r"C:\Program Files\Tailscale\tailscale.exe"
    try:
        return subprocess.run([path, *args], capture_output=True, text=True, timeout=30)
    except FileNotFoundError:
        raise SystemExit("Tailscale is not installed here.")
    except subprocess.TimeoutExpired:
        raise SystemExit("Tailscale did not answer. Open it, check that it is connected, and try again.")


def healthy(port=PORT):
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/health" % port, timeout=2) as response:
            body = json.load(response)
            return body.get("ok") is True and body.get("engine") == "kokoro"
    except (OSError, ValueError):
        return False


def wait_healthy(port, seconds=180, process=None):
    end = time.monotonic() + seconds
    while time.monotonic() < end and (process is None or process.poll() is None):
        if healthy(port):
            return True
        time.sleep(1)
    return False


def service_env():
    models = ROOT / "models"
    env = {name: value for name, value in os.environ.items() if not name.startswith("TTS_")}
    # The device key file is always set, so the service is never open to everyone.
    env.update(TTS_MODEL=str(models / "kokoro-v1_0.pth"), TTS_VOICES=str(models / "am_michael.pt"), TTS_VOICE="am_michael", TTS_DEVICE_KEYS=str(ROOT / "device-keys"),
               HF_HOME=str(ROOT / "hf-cache"), HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", PYTHONDONTWRITEBYTECODE="1", PYTHONUTF8="1")
    # Lets the call page inside HighLevel use this computer too. Same rule as run-local-mac.sh.
    secret = ROOT / "pass-secret"
    if secret.is_file() and len(secret.read_text(encoding="ascii").strip()) >= 32:
        env.update(TTS_PASS_SECRET=secret.read_text(encoding="ascii").strip(), TTS_ALLOW_ORIGIN=os.environ.get("TTS_ALLOW_ORIGIN", "https://a2zmcpv1.netlify.app"))
    return env


def start_service(port, log, **env):
    return subprocess.Popen([str(PYTHON), "-m", "uvicorn", "--app-dir", str(SERVICE), "app:app", "--host", "127.0.0.1", "--port", str(port), "--workers", "1", "--no-access-log"],
                            env={**service_env(), **env}, stdin=subprocess.DEVNULL, stdout=log, stderr=log, creationflags=HIDDEN, cwd=str(ROOT))


def end(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def verdict(short, long):
    """Good enough for a backup: long speech is made faster than it plays, and short speech about as fast (the busy iMac measured 1.03).
    benchmark.py has the stricter gate for live calls."""
    factor = statistics.median(row["realTimeFactor"] for row in short)
    passed = not any(row["cached"] for row in [*short, long]) and factor <= 1.2 and long["realTimeFactor"] < 1
    return {"passed": passed, "shortMs": [row["ms"] for row in short], "shortFactor": factor, "longMs": long["ms"], "longFactor": long["realTimeFactor"]}


def speed_test():
    sys.path.insert(0, str(SERVICE))
    import benchmark
    (ROOT / "logs").mkdir(exist_ok=True)
    result, key = {"passed": False, "reason": "The service did not start. See logs/speed-test.log."}, os.urandom(32).hex()
    if healthy(TEST_PORT):
        raise SystemExit("Port %d is in use. Close the other voice test first." % TEST_PORT)
    with open(ROOT / "logs/speed-test.log", "w") as log:
        process = start_service(TEST_PORT, log, TTS_KEY=key)
        try:
            if wait_healthy(TEST_PORT, process=process):
                url = "http://127.0.0.1:%d/" % TEST_PORT
                try:
                    result = verdict([benchmark.measure(url, text, key) for text in benchmark.SHORT], benchmark.measure(url, benchmark.LONG, key))
                except Exception as error:  # a timeout is also a failed test
                    result = {"passed": False, "reason": type(error).__name__}
        finally:
            end(process)
    (ROOT / "speed.json").write_text(json.dumps(result))
    print(json.dumps(result, indent=2))
    print("Speed test PASSED. Next: windows-host.py share" if result["passed"] else "Speed test FAILED. Do not use this computer for the voice.")
    return result["passed"]


def install():
    if not (3, 10) <= sys.version_info[:2] <= (3, 12):
        raise SystemExit("Use Python 3.12. To install it: winget install Python.Python.3.12")
    source = Path(__file__).resolve().parent
    if healthy():
        raise SystemExit("The voice is running. Use windows-host.py stop first.")
    SERVICE.mkdir(parents=True, exist_ok=True)
    if source != SERVICE.resolve():
        for name in FILES:
            shutil.copy2(source / name, SERVICE / name)
    if not PYTHON.exists():
        subprocess.run([sys.executable, "-m", "venv", str(ROOT / "venv")], check=True)
    pip = [str(PYTHON), "-m", "pip", "install", "--disable-pip-version-check", "--only-binary=:all:"]
    subprocess.run([*pip, "-r", str(source / "requirements-mac.txt"), "-c", str(source / "constraints.txt")], check=True)
    subprocess.run([*pip, "--no-deps", SPACY], check=True)
    subprocess.run([str(PYTHON), str(source / "fetch-torch-models.py"), str(ROOT / "models")], check=True)
    (ROOT / "device-keys").touch()
    if not (ROOT / "pass-secret").exists():
        (ROOT / "pass-secret").write_text(os.urandom(32).hex(), encoding="ascii")
    return speed_test()


def run():
    """Keep the service up. Started at sign-in by pythonw, which has no window and no output."""
    stop_file = ROOT / "stop"
    (ROOT / "logs").mkdir(exist_ok=True)
    if healthy():
        return
    stop_file.unlink(missing_ok=True)
    while not stop_file.exists():
        with open(ROOT / "logs/service.log", "w") as log:
            process = start_service(PORT, log)
            try:
                while process.poll() is None and not stop_file.exists():
                    time.sleep(1)
            finally:
                end(process)
        for _ in range(10):
            if not stop_file.exists():
                time.sleep(1)


def port_taken():
    """True when port 443 shares anything but this voice. Shares on other ports stay as they are."""
    try:
        current = json.loads(tailscale("serve", "status", "--json").stdout or "{}") or {}
    except ValueError:
        raise SystemExit("Tailscale gave an answer this tool does not know. Nothing was changed.")
    web = [item for name, item in (current.get("Web") or {}).items() if name.endswith(":443")]
    proxies = [handler.get("Proxy") for item in web for handler in (item.get("Handlers") or {}).values()]
    return ("443" in (current.get("TCP") or {}) or bool(web)) and proxies != ["http://127.0.0.1:%d" % PORT]


def share():
    try:
        passed = json.loads((ROOT / "speed.json").read_text())["passed"] is True
    except (OSError, ValueError, KeyError):
        passed = False
    if not passed:
        raise SystemExit("The speed test has not passed here. Run windows-host.py install first. Nothing was changed.")
    if tailscale("status").returncode:
        raise SystemExit("Turn Tailscale on first. Nothing was changed.")
    if "Funnel on" in tailscale("funnel", "status").stdout:
        raise SystemExit("Funnel is on, so this computer shares something with the public internet. Turn it off first. Nothing was changed.")
    if port_taken():
        raise SystemExit("This computer already shares something else on port 443. Nothing was changed.\n" + tailscale("serve", "status").stdout)
    # %USERPROFILE% keeps names with other alphabets out of the file.
    base = str(ROOT).replace(str(Path.home()), "%USERPROFILE%", 1)
    command = 'start "" "%s\\venv\\Scripts\\pythonw.exe" "%s\\service\\windows-host.py" run' % (base, base)
    startup_file().write_text("@echo off\n" + command + "\n", encoding="utf-8")
    if not healthy():
        subprocess.Popen([str(BIN / ("pythonw.exe" if WIN else "python")), str(SERVICE / "windows-host.py"), "run"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         creationflags=0x00000008 if WIN else 0, close_fds=True)  # DETACHED_PROCESS
    if not wait_healthy(PORT):
        raise SystemExit("The voice did not start. See " + str(ROOT / "logs/service.log") + ". It is not shared.")
    # "serve" is private to the tailnet. Never use "funnel" here: that is public.
    shared = tailscale("serve", "--bg", "--https=443", "http://127.0.0.1:%d" % PORT)
    if shared.returncode:
        raise SystemExit("Tailscale refused to share: " + (shared.stderr or shared.stdout).strip()[:300] + "\nOpen PowerShell as administrator and run share again.")
    print(tailscale("serve", "status").stdout)
    print("Shared with the tailnet only. Next: device-key.py add <computer> backup")


def stop():
    (ROOT / "stop").touch()
    startup_file().unlink(missing_ok=True)
    if "127.0.0.1:%d" % PORT in tailscale("serve", "status").stdout:
        off = tailscale("serve", "--https=443", "off")
        if off.returncode:
            raise SystemExit("The service is stopping, but Tailscale did not remove the share: " + (off.stderr or off.stdout).strip()[:300])
    print("Stopped and no longer shared.")


def status():
    print("Voice running: " + ("yes" if healthy() else "no"))
    print("Starts at sign-in: " + ("yes" if startup_file().exists() else "no"))
    print(tailscale("serve", "status").stdout)


if __name__ == "__main__":
    commands = {"install": install, "share": share, "run": run, "stop": stop, "status": status}
    if len(sys.argv) != 2 or sys.argv[1] not in commands:
        raise SystemExit(__doc__)
    raise SystemExit(1 if commands[sys.argv[1]]() is False else 0)
