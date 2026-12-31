#!/usr/bin/env python3
"""Replay one deterministic, audible H.264/AAC sample through a real recorder CLI."""
import argparse
import base64
import bisect
import contextlib
import hashlib
import json
import os
import signal
import secrets
import socket
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener


ROOM = 1010
FAULT = 9.55
SCENARIOS = {
    'first-503': 31, 'clock-early': 31, 'clock-late': 31, 'fixed-key': 31, 'stale-retry': 31,
    'double-cut': 43, 'short': 32, 'catch-up': 29, 'all-down': 34, 'manual-stop': 14.6,
}


class Sample:
    """Index a bounded FLV section starting with a random-access video frame."""

    def __init__(self, path, start, seconds):
        self.frames = []
        self.times = []
        self.key_indices = []
        self.key_times = []
        headers = {}
        with path.open('rb') as file:
            header = file.read(9)
            if header[:4] != b'FLV\x01':
                raise ValueError('expected FLV v1')
            self.header = header + file.read(int.from_bytes(header[5:9], 'big') - 9 + 4)
            zero = None
            origin = None
            while True:
                head = file.read(11)
                if not head:
                    break
                size = int.from_bytes(head[1:4], 'big')
                body = file.read(size + 4)
                if len(body) != size + 4 or int.from_bytes(body[-4:], 'big') != size + 11:
                    raise ValueError('truncated or malformed FLV tag')
                tag = head + body
                kind = head[0]
                if kind not in (8, 9):
                    continue
                if (kind == 8 and body[0] >> 4 != 10) or (kind == 9 and body[0] & 15 != 7):
                    raise ValueError('expected AAC/H.264')
                if body[1] == 0:
                    if origin is not None and headers.get(kind, b'')[11:] != tag[11:]:
                        raise ValueError('fixture crosses a decoder configuration change')
                    headers[kind] = tag
                    continue
                if body[1] != 1:
                    continue
                ts = (head[7] << 24) + int.from_bytes(head[4:7], 'big')
                key = kind == 9 and body[0] >> 4 == 1
                if zero is None and key:
                    zero = ts
                if origin is None:
                    if not key or (ts - zero) / 1000 < start:
                        continue
                    if set(headers) != {8, 9}:
                        raise ValueError('missing decoder headers')
                    origin = ts
                elapsed = (ts - origin) / 1000
                if elapsed >= seconds:
                    break
                if key:
                    self.key_indices.append(len(self.frames))
                    self.key_times.append(elapsed)
                self.frames.append(tag)
                self.times.append(elapsed)
        if len(self.key_indices) < 4 or self.times[-1] < seconds - 0.15:
            raise ValueError('reference too short for this scenario')
        self.prefix = self.header + b''.join(headers[k] for k in (9, 8))

    def key_at(self, elapsed):
        return self.key_indices[max(0, bisect.bisect_right(self.key_times, elapsed) - 1)]


class Replay:
    def __init__(self, sample, scenario, output):
        self.sample = sample
        self.scenario = scenario
        self.duration = SCENARIOS[scenario]
        self.output = output
        self.lock = threading.Lock()
        self.done = threading.Event()
        self.sample_sent = threading.Event()
        self.epoch = None
        self.attempts = dict.fromkeys('ABC', 0)
        self.events = []

    def now(self):
        return time.monotonic() - self.epoch if self.epoch is not None else 0

    def event(self, kind, **fields):
        with self.lock:
            self.events.append(dict(kind=kind, at=round(self.now(), 5), **fields))

    def response_code(self, route, attempt, now):
        if self.done.is_set() or now >= self.duration:
            return 503
        if route == 'C':
            return 503
        if route == 'A':
            if attempt == 1 or (self.scenario == 'double-cut' and now >= 26):
                return 200
            return 503
        if self.scenario == 'short':
            return 200
        if self.scenario in ('catch-up', 'all-down', 'manual-stop'):
            return 503
        if self.scenario == 'double-cut' and now >= 30.55:
            return 503
        if self.scenario in ('first-503', 'double-cut'):
            return 503 if attempt == 1 else 200
        available = FAULT + (9 if self.scenario == 'clock-late' else 4.7)
        return 200 if now >= available else 503

    def pauses(self):
        if self.scenario == 'short':
            return [(4, 1), (10, 3), (17, 6)]
        if self.scenario == 'catch-up':
            return [(FAULT, 9)]
        return []

    def send(self, handler, route):
        with self.lock:
            if self.epoch is None:
                self.epoch = time.monotonic()
            self.attempts[route] += 1
            attempt = self.attempts[route]
            start = self.now()
        code = self.response_code(route, attempt, start)
        self.event('request', route=route, attempt=attempt, status=code)
        handler.send_response(code)
        handler.send_header('Connection', 'close')
        if code != 200:
            handler.send_header('Content-Length', '0')
            handler.end_headers()
            return
        handler.send_header('Content-Type', 'video/x-flv')
        handler.end_headers()

        sample = self.sample
        stale = self.scenario == 'stale-retry' and route == 'B' and start < FAULT + 8.5
        index = sample.key_at(start)
        if self.scenario == 'fixed-key' and route == 'B':
            # Both versions join the identical cached GOP, even if the request was early.
            index = sample.key_at(15)
            self.done.wait(max(0, sample.times[index] - self.now()))
        if stale:
            index = sample.key_at(3)
        handler.wfile.write(sample.prefix)
        self.event('join', route=route, first_index=index, first_source_s=sample.times[index])
        pauses = list(self.pauses()) if route == 'A' and attempt == 1 else []
        try:
            while index < len(sample.frames) and not self.done.is_set():
                source_time = sample.times[index]
                if stale and source_time >= 5.5:
                    self.event('cached_burst_stalled', route=route, first_blocked=index)
                    self.done.wait(self.duration)
                    break
                if self.done.wait(max(0, source_time - self.now())):
                    break
                if route == 'B' and self.scenario == 'double-cut' and source_time >= 30.55:
                    self.event('fault', route=route, mode='eof', first_blocked=index)
                    break
                if route == 'A' and attempt == 1:
                    if self.scenario not in ('short', 'catch-up') and source_time >= FAULT:
                        self.event('fault', route=route, mode='silence', first_blocked=index)
                        self.done.wait(self.duration)
                        break
                    if pauses and source_time >= pauses[0][0]:
                        at, duration = pauses.pop(0)
                        self.event('fault', route=route, mode='hold', first_blocked=index, duration=duration)
                        if self.done.wait(max(0, at + duration - self.now())):
                            break
                        self.event('resume', route=route)
                handler.wfile.write(sample.frames[index])
                index += 1
            if index == len(sample.frames):
                self.sample_sent.set()
                # Last packet usually precedes the horizon by a few milliseconds.
                # Keep this socket open so EOF cannot create a spurious final reconnection.
                self.done.wait(max(0, self.duration - self.now()))
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        finally:
            self.event('route_end', route=route, last_index=index - 1)

    def serve(self, stack, handler):
        server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .05}, daemon=True)
        thread.start()
        stack.callback(server.server_close)
        stack.callback(server.shutdown)
        return 'http://127.0.0.1:' + str(server.server_port)

    def media_handler(self, route):
        replay = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if urlsplit(self.path).path != '/live.flv':
                    self.send_error(404)
                    return
                replay.send(self, route)

        return Handler

    def api_handler(self, hosts):
        replay = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def json(self, data):
                payload = json.dumps(data).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_GET(self):
                path = urlsplit(self.path).path
                live = int(not replay.done.is_set() and replay.now() < replay.duration)
                if path.endswith('/getInfoByRoom'):
                    data = {'room_info': {'room_id': ROOM, 'uid': ROOM, 'live_status': live, 'title': 'Replay'},
                            'anchor_info': {'base_info': {'uname': 'Replay'}}}
                elif path.endswith('/getRoomPlayInfo'):
                    codec = {'codec_name': 'avc', 'current_qn': 250, 'accept_qn': [10000, 250], 'base_url': '/live.flv',
                             'url_info': [{'host': h, 'extra': ''} for h in hosts]}
                    data = {'live_status': live, 'encrypted': False, 'playurl_info': {'playurl': {'stream': [
                        {'protocol_name': 'http_stream', 'format': [{'format_name': 'flv', 'codec': [codec]}]}]}}}
                else:
                    self.json({'code': -1, 'message': 'No chat or external API in this replay'})
                    return
                self.json({'code': 0, 'message': '0', 'data': data})

            def do_POST(self):
                if self.path != '/events':
                    self.send_error(404)
                    return
                e = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                replay.event('webhook', event=e['EventType'], file=e.get('EventData', {}).get('RelativePath'))
                self.json({'ok': True})

        return Handler

    def run(self, cli, capture=False):
        originals = self.output / 'outputs'
        originals.mkdir()
        with contextlib.ExitStack() as stack:
            hosts = [self.serve(stack, self.media_handler(r)) for r in 'ABC']
            api = self.serve(stack, self.api_handler(hosts))
            env = {k: v for k, v in os.environ.items() if not k.startswith(('BREC_', 'BILILIVERECORDER_'))}
            env['BILILIVERECORDER_LOG_FILE_PATH'] = str(self.output / 'core.log')
            args = [str(cli), 'portable', str(originals), str(ROOM), '--mode', 'Standard', '--live-api-host', api,
                    '--webhook-url', api + '/events', '--danmaku', 'None', '--loglevel', 'Debug']
            stop_request = None
            if self.scenario == 'manual-stop':
                # Bind the packaged recorder's private room-control API for a real Stop action.
                with socket.socket() as reserved:
                    reserved.bind(('127.0.0.1', 0))
                    control = 'http://127.0.0.1:' + str(reserved.getsockname()[1])
                user, password = 'replay', secrets.token_urlsafe(24)
                env.update(BREC_HTTP_BASIC_USER=user, BREC_HTTP_BASIC_PASS=password)
                token = base64.b64encode(f'{user}:{password}'.encode()).decode()
                stop_request = Request(f'{control}/api/room/{ROOM}/stop', method='POST', data=b'',
                                       headers={'Authorization': 'Basic ' + token})
                args.extend(['--http-bind', control, '--enable-file-browser', 'false'])
            if capture:
                originals = self.output / 'outputs' / 'originals'
                originals.mkdir()
                args = [str(cli), str(Path(__file__).with_name("capture.mjs").resolve()), str(originals), str(ROOM), api]
                if stop_request:
                    args.append(control)
            log = stack.enter_context((self.output / 'recorder.log').open('wb'))
            proc = subprocess.Popen(args, cwd=self.output, stdout=log, stderr=subprocess.STDOUT, env=env)
            sizes = {}
            begin = time.monotonic()
            closed = False
            try:
                while proc.poll() is None:
                    if self.epoch is None and time.monotonic() - begin > 25:
                        raise RuntimeError('CLI did not connect to the fixture')
                    for f in originals.rglob('*.flv'):
                        size = f.stat().st_size
                        if size != sizes.get(f):
                            self.event('file_size', file=f.name, bytes=size)
                            sizes[f] = size
                    if self.epoch is not None and self.now() >= self.duration:
                        if stop_request and not self.done.is_set():
                            self.event('manual_stop')
                            with build_opener(ProxyHandler({})).open(stop_request, timeout=8) as response:
                                if response.status != 200:
                                    raise RuntimeError('room stop rejected')
                                self.event('manual_stop_ack')
                        # These audits require the complete sample. At the nominal deadline the
                        # sender can still be waking up for the last AAC packet. Never cancel
                        # its wait early, or relax the packet checks to hide a truncated replay.
                        finished = self.scenario in ('first-503', 'short') or (
                            capture and self.scenario not in ('all-down', 'manual-stop'))
                        if finished and not self.sample_sent.wait(2):
                            raise RuntimeError('replay sender did not deliver the complete sample')
                        self.done.set()
                        with self.lock:
                            opened = {e['file'] for e in self.events if e.get('event') == 'FileOpening'}
                            sealed = {e['file'] for e in self.events if e.get('event') == 'FileClosed'}
                        closed = bool(opened) and opened == sealed and len(opened) == len(sizes)
                        if closed and self.now() >= self.duration + 0.5:
                            break
                        if self.now() > self.duration + 12:
                            raise RuntimeError('recording files did not close after end of replay')
                    time.sleep(.04)
            finally:
                self.done.set()
                if proc.poll() is None:
                    self.event('stop')
                    # Windows CI services have no attached console. The test owns this
                    # isolated process and checks all FileClosed events before successful exit.
                    if os.name == 'nt':
                        proc.terminate()
                    else:
                        proc.send_signal(signal.SIGINT)
                    try:
                        proc.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
                        raise RuntimeError('CLI did not stop')
        self.output.joinpath('events.json').write_text(json.dumps(self.events, indent=2))
        if not closed or self.epoch is None or self.now() < self.duration:
            raise RuntimeError('CLI did not complete the requested recording')


def main():
    p = argparse.ArgumentParser(description=__doc__)
    engine = p.add_mutually_exclusive_group(required=True)
    engine.add_argument('--cli', type=Path)
    engine.add_argument('--capture', type=Path, help='Node executable for the independent capture engine')
    p.add_argument('--output', type=Path, required=True, help='fresh directory for this run')
    p.add_argument('--scenario', choices=SCENARIOS, required=True)
    p.add_argument('--source', type=Path, help='optional single-epoch AVC/AAC FLV')
    p.add_argument('--start', type=float, default=0)
    p.add_argument('--ffmpeg', default='ffmpeg')
    args = p.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    source = args.source
    if not source:
        source = output / 'generated.flv'
        subprocess.run([args.ffmpeg, '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30',
                        '-f', 'lavfi', '-i', 'aevalsrc=sin(2*PI*(280*t+9*t*t)):s=48000', '-t',
                        str(args.start + SCENARIOS[args.scenario] + 4), '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
                        '-g', '90', '-keyint_min', '90', '-sc_threshold', '0', '-c:a', 'aac', '-f', 'flv', str(source)], check=True)
    sample = Sample(source, args.start, SCENARIOS[args.scenario])
    ref = output / 'reference.flv'
    with ref.open('wb') as f:
        f.write(sample.prefix)
        for tag in sample.frames:
            f.write(tag)
    replay = Replay(sample, args.scenario, output)
    replay.run((args.capture or args.cli).resolve(), capture=bool(args.capture))
    print(args.scenario, 'reference SHA256', hashlib.sha256(ref.read_bytes()).hexdigest(), output)


if __name__ == '__main__':
    main()
