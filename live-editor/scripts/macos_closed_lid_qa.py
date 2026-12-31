"""Run an isolated Bilibili candidate or a local opening fixture on a real Mac."""
import argparse
import base64
import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import shutil
import signal
import struct
import subprocess
import threading
import time
from urllib.request import build_opener, ProxyHandler, Request


def snapshot():
    lid = subprocess.check_output(
        ["/usr/sbin/ioreg", "-r", "-k", "AppleClamshellState", "-d", "1"], text=True, timeout=4
    )
    power = subprocess.check_output(["/usr/bin/pmset", "-g", "batt"], text=True, timeout=4)
    closed = re.search(r'"AppleClamshellState" = (Yes|No)', lid)
    battery = re.search(r"(\d+)%", power)
    return {
        "at": time.time(),
        "closed": closed.group(1) == "Yes" if closed else None,
        "batteryOnly": "Battery Power" in power,
        "percent": int(battery.group(1)) if battery else None,
    }


def wait_for(check, seconds, message):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.25)
    raise RuntimeError(message)


def request(origin, route, headers, data=None):
    if not re.fullmatch(r"http://127\.0\.0\.1:[0-9]+", origin):
        raise RuntimeError("Unexpected local endpoint")
    message = Request(origin + route, headers={**headers, "Content-Type": "application/json"},
                      data=json.dumps(data).encode() if data is not None else None)
    with build_opener(ProxyHandler({})).open(message, timeout=5) as result:
        return json.load(result)


def write_config(folder, room, settings=None):
    folder.mkdir(parents=True, mode=0o700)

    def optional(value):
        return {"HasValue": True, "Value": value}

    config = {"version": 3, "global": {key: optional(value) for key, value in (settings or {}).items()},
              "rooms": [{"RoomId": optional(room), "AutoRecord": optional(True)}]}
    (folder / "config.json").write_text(json.dumps(config))


def stop_child(proc):
    if proc.poll() is not None:
        return
    proc.send_signal(signal.SIGINT)
    try:
        proc.wait(timeout=12)
    except subprocess.TimeoutExpired:
        proc.terminate()
        proc.wait(timeout=5)


def watch(app, evidence, room, seconds):
    data = evidence / "data"
    exports = evidence / "exports"
    preferences = evidence / "preferences"
    exports.mkdir(mode=0o700)
    preferences.mkdir(mode=0o700)
    write_config(data / "originals", room)
    native = app / "Contents/MacOS/CaiboDesktop"
    env = {**os.environ, "CAIBO_DATA_ROOT": str(data), "CAIBO_EXPORT_ROOT": str(exports),
           "CFFIXED_USER_HOME": str(preferences), "CAIBO_CLOSED_LID_PILOT": "1"}
    with (evidence / "native.log").open("w") as log, (evidence / "samples.ndjson").open("w", buffering=1) as samples:
        proc = subprocess.Popen([native, "-ApplePersistenceIgnoreState", "YES"], env=env,
                                stdout=log, stderr=subprocess.STDOUT)
        origin, headers = None, {}
        try:
            descriptor = data / "desktop-service.json"
            wait_for(descriptor.is_file, 45, "Isolated recorder did not start")
            record = json.loads(descriptor.read_text())
            if Path(record["dataPath"]).resolve() != data:
                raise RuntimeError("Desktop data path mismatch")
            origin, headers = record["origin"], {"X-Caibo-Instance": record["token"]}
            print(f"Isolated candidate running. Evidence: {evidence}", flush=True)
            deadline = time.monotonic() + seconds
            previous = None
            while time.monotonic() < deadline and proc.poll() is None:
                result = snapshot()
                try:
                    status = request(origin, "/internal/desktop", headers, {"action": "closedLidPreflight"})
                    result.update(status.get("closedLid", {}))
                except OSError:
                    result["backendTimeout"] = True
                samples.write(json.dumps(result) + "\n")
                state = tuple(result.get(key) for key in ("closed", "batteryOnly", "online", "listening", "connecting"))
                if state != previous:
                    print(json.dumps(result), flush=True)
                    previous = state
                time.sleep(3)
        finally:
            if proc.poll() is None and origin:
                try:
                    response = request(origin, "/internal/desktop", headers, {"action": "quit", "confirmed": True})
                    if response.get("quitAccepted"):
                        proc.terminate()
                        proc.wait(timeout=5)
                        wait_for(lambda: not descriptor.exists(), 40, "Isolated backend did not complete shutdown")
                except OSError:
                    pass
            stop_child(proc)


def fixture(app, evidence, after_lid, standby_seconds, trigger, late_tail=False):
    runtime = app / "Contents/Resources/runtime"
    ffmpeg = runtime / "ffmpeg/ffmpeg"
    ffprobe = runtime / "ffmpeg/ffprobe"
    media = evidence / "fixture.flv"
    subprocess.run([ffmpeg, "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10",
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "8",
                    "-c:v", "libx264", "-preset", "ultrafast", "-g", "10", "-c:a", "aac", "-f", "flv", media],
                   check=True, timeout=20)
    room = 25034104
    opened = threading.Event()
    tail_ready = threading.Event()
    release_tail = threading.Event()
    sent_media = threading.Event()
    end_stream = threading.Event()
    connection_ready = threading.Event()
    fixture_done = threading.Event()
    transfers = []
    raw = media.read_bytes()

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args):
            pass

        def open_websocket(self):
            accepted = hashlib.sha1((self.headers["Sec-WebSocket-Key"] +
                                     "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
            self.send_response(101)
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", base64.b64encode(accepted).decode())
            self.end_headers()
            self.close_connection = True
            self.connection.settimeout(4)
            header = self.rfile.read(2)
            if len(header) < 2 or header[0] & 15 != 2:
                return
            length = header[1] & 127
            if length == 126:
                length = int.from_bytes(self.rfile.read(2), "big")
            if length < 16 or length > 4096:
                return
            mask = self.rfile.read(4) if header[1] & 128 else bytes(4)
            body = bytes(b ^ mask[i % 4] for i, b in enumerate(self.rfile.read(length)))
            if len(body) != length or body[8:12] != b"\0\0\0\x07":
                return

            def send(operation, content):
                packet = struct.pack(">IHHII", 16 + len(content), 16, 1, operation, 1) + content
                self.wfile.write(bytes([0x82, len(packet)]) + packet)
                self.wfile.flush()

            try:
                send(8, b'{"code":0}')
                connection_ready.set()
                while not opened.wait(1):
                    if fixture_done.is_set():
                        return
                    send(3, bytes(4))
                send(5, json.dumps({"cmd": "LIVE", "roomid": room}).encode())
                while not end_stream.wait(1):
                    send(3, bytes(4))
            except OSError:
                pass

        def do_GET(self):
            if trigger == "push" and self.headers.get("Upgrade", "").lower() == "websocket":
                self.open_websocket()
                return
            route = self.path.split("?")[0].split("/")[-1]
            if route == "fixture.flv":
                transfers.append(time.time())
                self.send_response(200)
                self.send_header("Content-Type", "video/x-flv")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                try:
                    for offset in range(0, len(raw), 4096):
                        if late_tail and offset + 4096 >= len(raw):
                            tail_ready.set()
                            if not release_tail.wait(12):
                                return
                            time.sleep(.12)
                        block = raw[offset:offset + 4096]
                        self.wfile.write(f"{len(block):x}\r\n".encode() + block + b"\r\n")
                        self.wfile.flush()
                        time.sleep(0.035)
                    sent_media.set()
                    end_stream.wait(15)
                    self.wfile.write(b"0\r\n\r\n")
                except OSError:
                    pass
                return
            code, data = 0, {}
            if route == "nav":
                data = {"wbi_img": {"img_url": "/" + "a" * 32 + ".png", "sub_url": "/" + "b" * 32 + ".png"}}
            elif route == "getInfoByRoom":
                data = {"room_info": {"room_id": room, "uid": 123, "live_status": int(opened.is_set()),
                                      "title": "合盖开播验证", "area_id": 1, "parent_area_id": 1},
                        "anchor_info": {"base_info": {"uname": "试验直播间"}}}
            elif route == "getDanmuInfo" and trigger == "push":
                data = {"token": "fixture", "host_list": [{"host": "127.0.0.1", "port": 0, "wss_port": 0,
                                                         "ws_port": server.server_port}]}
            elif route == "getRoomPlayInfo":
                codec = {"codec_name": "avc", "base_url": "/fixture.flv", "current_qn": 10000,
                         "accept_qn": [10000], "url_info": [{"host": origin, "extra": ""}]}
                stream = {"protocol_name": "http_stream", "format": [{"format_name": "flv", "codec": [codec]}]}
                data = {"live_status": int(opened.is_set()), "encrypted": False,
                        "playurl_info": {"playurl": {"stream": [stream]}}}
            else:
                code = -404
            payload = json.dumps({"code": code, "data": data}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    origin = f"http://127.0.0.1:{server.server_port}"
    threading.Thread(target=server.serve_forever, daemon=True).start()
    data_dir = evidence / "originals"
    write_config(data_dir, room)
    # Only the test harness can substitute a loopback transport. It imports
    # the actual signed server modules and uses the archived Node binary.
    driver = evidence / "driver"
    helpers = driver / "test/helpers"
    helpers.mkdir(parents=True)
    (driver / "server").symlink_to(runtime.parent / "live-editor/server", target_is_directory=True)
    for script in ("bili-capture-opening.mjs", "bili-capture-process.mjs"):
        shutil.copy2(Path(__file__).resolve().parents[1] / "test/helpers" / script, helpers / script)
    report = {"trigger": trigger, "engine": "caibo", "lateTail": late_tail}
    events = evidence / "core.log"
    with events.open("w") as log:
        proc = subprocess.Popen([runtime / "node/node", helpers / "bili-capture-opening.mjs", str(server.server_port),
                                 str(room), ffmpeg], cwd=evidence, stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT)
        try:
            def command(value, marker, seconds=15):
                if value:
                    proc.stdin.write((value + "\n").encode())
                    proc.stdin.flush()

                def observed():
                    if proc.poll() is not None:
                        raise RuntimeError("Opening fixture failed. See core.log.")
                    return marker in events.read_text(errors="replace").splitlines()

                wait_for(observed, seconds, "Recorder did not report " + marker)

            command("", "standby-ready", 40)
            if trigger == "push" and not connection_ready.wait(14):
                raise RuntimeError("Core did not authenticate to the fixture WebSocket")
            if transfers:
                raise RuntimeError("Recording started while the fixture was offline")
            print("Fixture is in standby", flush=True)
            if after_lid:
                wait_for(lambda: (state := snapshot())["closed"] and state["batteryOnly"], 300,
                         "Waited five minutes for battery-only lid closure")
                time.sleep(standby_seconds)
                state = snapshot()
                if not state["closed"] or not state["batteryOnly"]:
                    raise RuntimeError("Lid opened or power changed before fixture broadcast")
            report["opening"] = snapshot()
            opened.set()
            if trigger == "probe":
                command("probe", "probe-complete")
            # A push must open well before the independent 30-second watchdog
            # poll. Require actual FLV media bytes instead of a filename alone.
            recording = wait_for(lambda: next((f for f in data_dir.rglob("*.flv")
                                               if f.stat().st_size > 32768), None), 10,
                                 "No recording bytes from the expected trigger")
            report["videoWrite"] = snapshot()
            if not (tail_ready if late_tail else sent_media).wait(12):
                raise RuntimeError("Fixture did not reach broadcast end")
            opened.clear()
            release_tail.set()
            command("refresh", "offline-confirmed")
            if not sent_media.wait(2):
                raise RuntimeError("Connection closed before the last video packets")
            end_stream.set()
            proc.stdin.write(b"quit\n")
            proc.stdin.close()
            if proc.wait(timeout=20) != 0:
                raise RuntimeError("Independent worker did not exit cleanly")
            probe = subprocess.check_output([ffprobe, "-v", "error", "-show_entries", "format=duration:stream=codec_type",
                                             "-of", "json", recording], text=True)
            report["media"] = json.loads(probe)
            report["streamRequests"] = len(transfers)
            report["mediaPath"] = str(recording)
            report["firstRequestMs"] = round((transfers[0] - report["opening"]["at"]) * 1000)
            if len(list(data_dir.rglob("*.flv"))) != 1:
                raise RuntimeError("Unexpected number of fixture recordings")
            if len(transfers) != 1 or {item["codec_type"] for item in report["media"]["streams"]} != {"audio", "video"}:
                raise RuntimeError("Expected one recording with audio and video")
            subprocess.run([ffmpeg, "-v", "error", "-xerror", "-i", recording, "-f", "null", "-"], check=True, timeout=12)
            # A decodable prefix is still a truncated recording. Require all
            # video and audio payloads in order, including the delayed tail.
            def packet_hashes(file):
                output = subprocess.check_output([ffprobe, "-v", "error", "-show_packets",
                    "-show_data_hash", "sha256", "-show_entries", "packet=codec_type,data_hash",
                    "-of", "json", file], text=True, timeout=12)
                packets = json.loads(output)["packets"]
                return {track: [p["data_hash"] for p in packets if p["codec_type"] == track]
                        for track in ("video", "audio")}

            original, recorded = packet_hashes(media), packet_hashes(recording)
            if not all(original.values()) or original != recorded:
                raise RuntimeError("Fixture lost or changed media packets at broadcast end")
            report["verifiedPackets"] = {key: len(values) for key, values in recorded.items()}
            (evidence / "fixture-result.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
            print(json.dumps(report, ensure_ascii=False), flush=True)
        finally:
            fixture_done.set()
            release_tail.set()
            end_stream.set()
            stop_child(proc)
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("watch", "fixture"))
    parser.add_argument("app", type=Path)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("--room", type=int, default=1852631778)
    parser.add_argument("--seconds", type=int, default=1200)
    parser.add_argument("--after-lid", action="store_true")
    parser.add_argument("--standby-seconds", type=int, choices=range(20, 601), metavar="20..600", default=90)
    parser.add_argument("--late-tail", action="store_true", help="Send the final FLV chunk after the offline notification")
    parser.add_argument("--trigger", choices=("probe", "push"), default="probe")
    arguments = parser.parse_args()
    app = arguments.app.resolve(strict=True)
    evidence = arguments.evidence.resolve()
    evidence.mkdir(mode=0o700)
    if arguments.mode == "watch":
        watch(app, evidence, arguments.room, arguments.seconds)
    else:
        fixture(app, evidence, arguments.after_lid, arguments.standby_seconds, arguments.trigger, arguments.late_tail)
