"""Launch the verified archive's app in isolation and close exactly that instance."""
import ctypes
import json
import os
import signal
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import build_opener, ProxyHandler, Request


def image(pid):
    buf = ctypes.create_string_buffer(4096)
    n = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pidpath(pid, buf, len(buf))
    return Path(os.fsdecode(buf.value)).resolve() if n > 0 else None


def check_window(app, stage, qa):
    native = app / "Contents/MacOS/CaiboDesktop"
    expected_backend = app / "Contents/Resources/runtime/node/node"
    data, exports = stage / "data", stage / "exports"
    prefs = stage / "preferences"
    for p in (data, exports, prefs):
        p.mkdir(mode=0o700)
    env = {**os.environ, "CAIBO_DATA_ROOT": str(data), "CAIBO_EXPORT_ROOT": str(exports),
           "CFFIXED_USER_HOME": str(prefs), "TMPDIR": str(stage), "HTTP_PROXY": "http://127.0.0.1:1",
           "HTTPS_PROXY": "http://127.0.0.1:1", "NO_PROXY": "127.0.0.1,localhost,::1", "NODE_USE_ENV_PROXY": "1"}
    descriptor, log = data / "desktop-service.json", data / "desktop-startup.log"
    with (qa / "native-process.log").open("xb") as output:
        proc = subprocess.Popen([native, "-ApplePersistenceIgnoreState", "YES"], cwd=stage,
                                env=env, stdout=output, stderr=subprocess.STDOUT)
        owned_backend = None
        try:
            deadline = time.monotonic() + 60
            while not (descriptor.is_file() and log.is_file() and f"[{proc.pid}] 界面已就绪" in log.read_text()):
                if proc.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("Candidate window did not become ready")
                time.sleep(.15)
            record = json.loads(descriptor.read_text())
            pid = int(record["pid"])
            if (image(proc.pid) != native or image(pid) != expected_backend or Path(record["dataPath"]).resolve() != data
                    or subprocess.check_output(["ps", "-p", str(pid), "-o", "ppid="]).strip() != str(proc.pid).encode()):
                raise RuntimeError("Isolated desktop or backend identity mismatch")
            owned_backend = pid
            capture = data / "bili-capture.json"
            deadline = time.monotonic() + 25
            while not capture.is_file() and time.monotonic() < deadline:
                time.sleep(.1)
            writer = json.loads(capture.read_text())
            worker = int(writer["pid"])
            expected_entry = app / "Contents/Resources/live-editor/server/bili-capture-worker.js"
            if (writer.get("engine") != "caibo" or image(worker) != expected_backend or worker == pid
                    or Path(writer["root"]).resolve() != data or Path(writer["entry"]).resolve() != expected_entry
                    or subprocess.check_output(["ps", "-p", str(worker), "-o", "ppid="]).strip() != str(pid).encode()):
                raise RuntimeError("Unexpected packaged recording process")
            origin = urlsplit(record["origin"])
            if origin.scheme != "http" or origin.hostname != "127.0.0.1" or not origin.port:
                raise RuntimeError("Invalid local backend origin")
            opener = build_opener(ProxyHandler({}))
            for route in ("/", "/api/state"):
                req = Request(record["origin"] + route, headers={"x-caibo-instance": record["token"]})
                with opener.open(req, timeout=8) as response:
                    body = response.read()
                    if response.status != 200 or (route == "/" and b'<div id="app">' not in body):
                        raise RuntimeError("Candidate UI failed to load")
                    if route == "/api/state" and Path(json.loads(body)["paths"]["exports"]).resolve() != exports:
                        raise RuntimeError("Candidate uses a different export directory")
            helper = Path(__file__).with_name("quit-macos-qa.swift")
            subprocess.run(["swift", helper, str(proc.pid), native], check=True, timeout=50)
            proc.wait(timeout=30)
            if (proc.returncode != 0 or descriptor.exists() or image(pid) == expected_backend
                    or capture.exists() or image(worker) == expected_backend):
                raise RuntimeError("Candidate failed to release its backend")
            return {"verifiedHttpStatus": [200, 200], "nativeExitCode": proc.returncode, "backendExited": True,
                    "desktopServiceDescriptorGone": True, "captureExited": True, "captureEngine": "caibo"}
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)
            if owned_backend and image(owned_backend) == expected_backend:
                try:
                    os.kill(owned_backend, signal.SIGTERM)
                except ProcessLookupError:
                    pass
            if log.is_file():
                (qa / "desktop-startup.log").write_bytes(log.read_bytes())
