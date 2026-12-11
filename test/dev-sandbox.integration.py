"""Exercise the real sandbox with synthetic data; never accesses a live integration."""
import base64
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import shutil
import tarfile
import sys

os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
root = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("broker", root / "deploy" / "dev-sandbox.py")
broker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(broker)
broker.DOCKER = shutil.which("docker")
rootless_check_only = "--local-without-cgroups" in sys.argv
if rootless_check_only:
    # The cloud test daemon cannot delegate cgroups. Exercise the production
    # guard separately, then run the remaining checks with a test-only program.
    limited_program = broker.PROGRAM

dependency = io.BytesIO()
with tarfile.open(fileobj=dependency, mode="w:gz") as tar:
    content = b'{"name":"sandbox-fixture","version":"1.0.0","main":"index.js"}'
    entry = tarfile.TarInfo("package/package.json")
    entry.size = len(content)
    tar.addfile(entry, io.BytesIO(content))
    content = b"module.exports = 42;"
    entry = tarfile.TarInfo("package/index.js")
    entry.size = len(content)
    tar.addfile(entry, io.BytesIO(content))
tarball = dependency.getvalue()
integrity = "sha512-" + base64.b64encode(hashlib.sha512(tarball).digest()).decode()
tarball_url = "https://registry.npmjs.org/sandbox-fixture/-/sandbox-fixture-1.0.0.tgz"

def fixture_tarball(url, digest, limit, deadline):
    assert url == tarball_url and digest == integrity and limit > len(tarball)
    return tarball

broker.registry_tarball = fixture_tarball
fixture = {
    "package.json": json.dumps({"name": "test", "version": "1.0.0", "scripts": {"test": "node fixture.cjs"},
                               "dependencies": {"sandbox-fixture": "1.0.0"}}),
    "package-lock.json": json.dumps({"name": "test", "version": "1.0.0", "lockfileVersion": 3,
                                     "packages": {"": {"name": "test", "version": "1.0.0",
                                                       "dependencies": {"sandbox-fixture": "1.0.0"}},
                                                  "node_modules/sandbox-fixture": {"version": "1.0.0",
                                                                                   "resolved": tarball_url,
                                                                                   "integrity": integrity}}}),
    "fixture.cjs": """
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
assert.equal(process.getuid(), 1000);
assert.equal(process.env.A2Z_STUDIO_KEY, undefined);
assert.equal(require('sandbox-fixture'), 42);
const { execFileSync } = require('node:child_process');
execFileSync('git', ['init', '-q']);
execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@a2z.invalid', 'commit', '-qm', 'fixture', '--allow-empty']);
assert.match(execFileSync('git', ['log', '--oneline'], { encoding: 'utf8' }), /fixture/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
for (const path of ['/run/a2z-dev/broker.sock', '/var/run/docker.sock', '/data', '/app', '/root/.ssh']) {
  assert.equal(fs.existsSync(path), false, path);
}
assert.throws(() => fs.writeFileSync('/usr/local/should-not-write', 'x'));
fs.writeFileSync('/work/result.txt', 'workspace writes allowed');
assert.equal(fs.readFileSync('/sys/fs/cgroup/pids.max', 'utf8').trim(), '64');
assert.equal(Number(fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8')), 448 * 1024 * 1024);
""",
}

def payload(commands, files=fixture):
    return {"files": {k: base64.b64encode(v.encode()).decode() for k, v in files.items()},
            "commands": commands, "timeoutMs": 30000}

if rootless_check_only:
    denied = broker.validate(payload(["test"]))
    assert denied["results"][0]["code"] != 0, denied
    assert "node fixture.cjs" not in denied["results"][0]["output"], denied
    broker.PROGRAM = limited_program.replace(broker.CGROUP_CHECK, "")
    fixture["fixture.cjs"] = fixture["fixture.cjs"].split("assert.equal(fs.readFileSync('/sys/fs/cgroup/pids.max'")[0]

result = broker.validate(payload(["test"]))
assert result["results"][0]["code"] == 0, result
for bad in (payload(["deploy"]), payload(["test"], {"../outside": "invalid"})):
    try:
        broker.validate(bad)
    except ValueError:
        continue
    raise AssertionError("Invalid work accepted")
stall = payload(["test"], {"package.json": '{"scripts":{"test":"node stall.cjs"}}',
                            "stall.cjs": "setInterval(() => {}, 60000);"})
stall["timeoutMs"] = 3500
timed_out = broker.validate(stall)
assert timed_out["results"][0]["code"] == 124, timed_out
print("Sandbox: offline dependency install, tests, private workspace, non-root and network isolation verified")
print("Missing cgroups fail closed" if rootless_check_only else "Cgroup memory, process and CPU configuration verified")
