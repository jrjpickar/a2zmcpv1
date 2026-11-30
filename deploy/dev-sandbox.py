#!/usr/bin/python3
"""Root-owned, socket-activated broker. Only the trusted dashboard container has the socket."""
import base64
import hashlib
import io
import json
import os
import pathlib
import socket
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request
import uuid

DOCKER = shutil.which("docker", path="/usr/bin:/usr/local/bin") or "/usr/bin/docker"
LIMIT = 80 * 1024 * 1024
DEP_LIMIT = 190 * 1024 * 1024
IMAGE = "a2z-dev-sandbox:trusted"
COMMANDS = {"test", "build", "lint", "typecheck", "check", "node-test"}
ENV = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/nonexistent"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def registry_url(raw):
    url = urllib.parse.urlsplit(raw)
    if (url.scheme != "https" or url.netloc != "registry.npmjs.org" or
            url.query or url.fragment or not url.path.endswith(".tgz") or "/-/" not in url.path):
        raise ValueError("Dependency must use a locked npm registry tarball.")
    return raw


def registry_tarball(url, integrity, limit, deadline):
    if not isinstance(integrity, str) or not integrity.startswith("sha512-"):
        raise ValueError("Dependency must have SHA-512 integrity.")
    expected = base64.b64decode(integrity[7:], validate=True)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(registry_url(url), timeout=min(20, max(1, deadline - time.monotonic()))) as response:
        buffer = io.BytesIO()
        while chunk := response.read(65536):
            buffer.write(chunk)
            if buffer.tell() > limit or time.monotonic() >= deadline:
                raise ValueError("Dependency download limit reached.")
        data = buffer.getvalue()
    if hashlib.sha512(data).digest() != expected:
        raise ValueError("Dependency integrity mismatch.")
    return data


def allowed_path(raw):
    path = pathlib.PurePosixPath(raw)
    if (not raw or path.is_absolute() or str(path) != raw or "\\" in raw or
            any(part in ("..", ".git", ".npmrc", ".a2z-deps", "node_modules") or
                part.startswith(".env") for part in path.parts)):
        raise ValueError("Invalid development workspace path.")
    return raw


def add(tar, name, data):
    entry = tarfile.TarInfo(allowed_path(name))
    entry.size = len(data)
    entry.mode = 0o644
    tar.addfile(entry, io.BytesIO(data))


def package_archive(tar, files, deadline):
    lock_bytes = files.pop("package-lock.json", None)
    if lock_bytes is not None:
        lock = json.loads(lock_bytes)
        packages = lock.get("packages")
        if not isinstance(packages, dict):
            raise ValueError("Development sandbox requires npm lockfile v2 or v3.")
        if len(packages) > 3000:
            raise ValueError("Dependency count exceeds sandbox limit.")
        cached = {}
        remaining = DEP_LIMIT
        for name, package in packages.items():
            if time.monotonic() >= deadline:
                raise ValueError("Dependency preparation deadline exceeded.")
            resolved = package.get("resolved")
            if package.get("link") is True:
                link = allowed_path(resolved)
                if link + "/package.json" not in files:
                    raise ValueError("Linked workspace must be inside the repository.")
                continue
            if not resolved:
                if name.startswith("node_modules/") and not package.get("inBundle"):
                    raise ValueError("All dependencies must use locked registry tarballs.")
                continue
            url = registry_url(resolved)
            if ("os" in package and ("!linux" in package["os"] or
                                      "linux" not in package["os"] and any(not x.startswith("!") for x in package["os"]))) or (
                "cpu" in package and ("!x64" in package["cpu"] or
                                      "x64" not in package["cpu"] and any(not x.startswith("!") for x in package["cpu"]))):
                continue
            integrity = package.get("integrity")
            key = (url, integrity)
            if key not in cached:
                data = registry_tarball(url, integrity, min(remaining, 48 * 1024 * 1024), deadline)
                remaining -= len(data)
                dep = "a2z-sandbox-deps/" + str(len(cached)) + ".tgz"
                add(tar, dep, data)
                cached[key] = dep
            package["resolved"] = "file:/work/" + cached[key]
        files["package-lock.json"] = json.dumps(lock).encode()
    for name, data in files.items():
        add(tar, name, data)
    return lock_bytes is not None


# Fixed commands, fixed image, and no repository-derived Docker options.
CGROUP_CHECK = r"""
read -r pids < /sys/fs/cgroup/pids.max
read -r memory < /sys/fs/cgroup/memory.max
read -r quota period < /sys/fs/cgroup/cpu.max
test "$pids" = 64
test "$memory" = 469762048
test "$quota" -gt 0
test "$((quota * 4))" -le "$((period * 3))"
"""
PROGRAM = "set -eu\n" + CGROUP_CHECK + r"""
tar xf - --no-same-owner --no-same-permissions
mode="$1"
shift
if [ "$mode" = install ]; then
  npm ci --cache /work/a2z-sandbox-deps/cache --offline --ignore-scripts --no-audit --no-fund --logs-max=0
fi
rm -rf a2z-sandbox-deps /tmp/.npm
for command in "$@"; do
  case "$command" in
    node-test) node --test ;;
    test|build|lint|typecheck|check) npm run "$command" ;;
    *) exit 125 ;;
  esac
done
"""


def docker_command(name, install, commands):
    return [
        DOCKER, "run", "--rm", "-i", "--name", name, "--pull", "never",
        "--label", "a2z.dev-sandbox=1", "--network", "none", "--cgroupns", "private", "--read-only", "--user", "1000:1000",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
        "--pids-limit", "64", "--cpus", "0.75", "--memory", "448m", "--memory-swap", "448m",
        "--ulimit", "nofile=256:256", "--ulimit", "fsize=201326592:201326592",
        "--tmpfs", "/work:rw,exec,nosuid,nodev,size=384m,uid=1000,gid=1000,mode=0700",
        "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=24m,uid=1000,gid=1000,mode=0700",
        "--log-driver", "none", "--workdir", "/work", "--env", "HOME=/tmp",
        "--env", "NODE_OPTIONS=--max-old-space-size=192", "--env", "CI=1",
        "--entrypoint", "/bin/sh", IMAGE, "-c", PROGRAM, "sandbox",
        "install" if install else "skip", *commands,
    ]


def validate(payload):
    commands = payload["commands"]
    if not isinstance(commands, list) or not commands or len(commands) > 5 or not all(
            isinstance(item, str) and item in COMMANDS for item in commands):
        raise ValueError("Development command is not allowed.")
    raw = payload["files"]
    if not isinstance(raw, dict) or len(raw) > 5000:
        raise ValueError("Invalid development workspace.")
    if "a2z-sandbox-deps" in raw or any(name.startswith("a2z-sandbox-deps/") for name in raw):
        raise ValueError("Dependency directory is reserved.")
    files = {allowed_path(name): base64.b64decode(data, validate=True) for name, data in raw.items()}
    remaining = min(600, max(1, int(payload["timeoutMs"]) / 1000))
    started = time.monotonic()
    deadline = started + remaining
    name = "a2z-dev-" + uuid.uuid4().hex
    with tempfile.TemporaryFile() as archive:
        with tarfile.open(fileobj=archive, mode="w") as tar:
            install = package_archive(tar, files, deadline)
        archive.seek(0)
        tail = bytearray()
        try:
            with subprocess.Popen(docker_command(name, install, commands), stdin=archive,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=ENV) as proc:
                import selectors
                with selectors.DefaultSelector() as select:
                    select.register(proc.stdout, selectors.EVENT_READ)
                    while time.monotonic() < deadline:
                        if not select.select(max(0, deadline - time.monotonic())):
                            break
                        data = os.read(proc.stdout.fileno(), 8192)
                        if not data:
                            break
                        tail[:] = (tail + data)[-8000:]
                try:
                    code = proc.wait(timeout=max(.01, deadline - time.monotonic()))
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
                    code = 124
        finally:
            subprocess.run([DOCKER, "rm", "-f", name], env=ENV, timeout=15,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    return {"results": [{"command": " + ".join(commands), "code": code,
                         "ms": round((time.monotonic() - started) * 1000), "output": tail.decode(errors="replace")}]}


def serve():
    listener = socket.socket(fileno=3)
    while True:
        conn, _ = listener.accept()
        with conn:
            conn.settimeout(15)
            try:
                with conn.makefile("rb") as reader:
                    line = reader.readline(LIMIT + 1)
                if len(line) > LIMIT or not line.endswith(b"\n"):
                    raise ValueError("Development request exceeds sandbox limit.")
                reply = validate(json.loads(line))
            except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError):
                # Do not log paths, repository content, credentials, or dependency URLs.
                print('{"event":"dev_sandbox_request_failed"}', flush=True)
                reply = {"error": "Sandbox rejected the workspace or could not run it. Check broker status and locked public dependencies."}
            try:
                conn.sendall(json.dumps(reply).encode())
            except OSError:
                pass


if __name__ == "__main__":
    if sys.argv[1:] == ["--cleanup"]:
        ids = subprocess.check_output([DOCKER, "ps", "-aq", "--filter", "label=a2z.dev-sandbox=1"],
                                      env=ENV, timeout=15, text=True).splitlines()
        if ids:
            subprocess.run([DOCKER, "rm", "-f", *ids], env=ENV, timeout=15, check=True, stdout=subprocess.DEVNULL)
    else:
        serve()
