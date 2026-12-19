// Offline, real CLI + synthetic FLV and WebSocket replay, not a live platform test.
// Usage: node scripts/replay-bili-outage.mjs <offline-cli> <empty-results-dir> [matching-live-editor-dir]
// In a disposable checkout only, replace the WBI URL declaration in HttpApiClient.cs with:
// var URL = this.ApiHost.StartsWith("http://127.0.0.1:", StringComparison.Ordinal) ?
//   this.ApiHost + "/x/web-interface/nav" : throw new InvalidOperationException("offline-fixture-loopback-only");
// Build the CLI against local dependencies. The same substitution is required on BOTH builds.
// The production executable intentionally fails the startup guard below.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { availableLocalPort, listenLocal } from '../server/local-endpoint.js';
import { stopChild } from '../server/child-stop.js';

const [cli, output, editor = fileURLToPath(new URL('../', import.meta.url))] = process.argv.slice(2);
assert(cli && output, 'Supply an offline fixture CLI and a fresh output directory');
const binary = await fs.readFile(path.join(path.dirname(cli), 'BililiveRecorder.Core.dll'));
assert(binary.includes(Buffer.from('offline-fixture-loopback-only', 'utf16le')) &&
  !binary.includes(Buffer.from('https://api.bilibili.com/x/web-interface/nav', 'utf16le')),
  'This experiment requires a loopback-only fixture build, never the installed application');
const load = file => import(pathToFileURL(path.resolve(editor, 'server', file)).href);
const room = 25034104;
const hash = data => createHash('sha256').update(data).digest('hex');
const seconds = ms => +(ms / 1000).toFixed(3);

// No B frames. A unique compressed AVC access unit identifies the same picture on both
// sides even if the recorder renumbers timestamps or opens a new file.
function parseFlv(bytes) {
  assert.equal(bytes.toString('ascii', 0, 3), 'FLV');
  const tags = [];
  for (let i = bytes.readUInt32BE(5) + 4; i + 15 <= bytes.length;) {
    const next = i + 15 + bytes.readUIntBE(i + 1, 3);
    assert(next <= bytes.length, 'Truncated test FLV');
    const data = bytes.subarray(i, next);
    const ms = data.readUIntBE(4, 3) + data[7] * 16777216;
    const frame = data[0] === 9 && data[12] === 1 ? hash(data.subarray(16, -4)) : null;
    tags.push({ data, ms, frame });
    i = next;
  }
  return tags;
}

function synthesize() {
  return execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=192x108:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '43',
    '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-g', '25', '-keyint_min', '25', '-sc_threshold', '0', '-bf', '0',
    '-c:a', 'aac', '-b:a', '32k', '-flvflags', 'no_duration_filesize', '-f', 'flv', 'pipe:1'
  ], { maxBuffer: 12 * 1024 * 1024 });
}

function frame(action, content) {
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(JSON.stringify(content));
  const packet = Buffer.alloc(16 + payload.length);
  packet.writeUInt32BE(packet.length);
  packet.writeUInt16BE(16, 4);
  packet.writeUInt16BE(1, 6);
  packet.writeUInt32BE(action, 8);
  packet.writeUInt32BE(1, 12);
  payload.copy(packet, 16);
  const header = Buffer.from(packet.length < 126 ? [130, packet.length] : [130, 126, packet.length >> 8, packet.length & 255]);
  return Buffer.concat([header, packet]);
}

// Only the short masked join/heartbeat packets of our own fixture client are accepted.
function upgrade(req, socket, joined) {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  let pending = Buffer.alloc(0);
  socket.on('error', () => {});
  socket.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 2) {
      const short = pending[1] & 127;
      if (short === 127 || !(pending[1] & 128)) return socket.destroy();
      const offset = short === 126 ? 4 : 2;
      if (pending.length < offset) return;
      const length = short === 126 ? pending.readUInt16BE(2) : short;
      if (pending.length < offset + 4 + length) return;
      const opcode = pending[0] & 15;
      if (opcode === 8) return socket.destroy();
      const payload = pending.subarray(offset + 4, offset + 4 + length);
      for (let i = 0; i < payload.length; i++) payload[i] ^= pending[offset + i % 4];
      pending = pending.subarray(offset + 4 + length);
      if (opcode !== 2 || payload.length < 16) continue;
      const action = payload.readUInt32BE(8);
      if (action === 7) {
        socket.write(frame(8, { code: 0 }));
        joined(socket);
      } else if (action === 2) socket.write(frame(3, Buffer.alloc(4)));
    }
  });
}

async function recordings(root) {
  const paths = [];
  for (const entry of await fs.readdir(root, {withFileTypes: true})) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) paths.push(...await recordings(full));
    if (entry.isFile() && full.endsWith('.flv')) paths.push(full);
  }
  return paths;
}

async function until(check, description, timeout = 15000) {
  const end = performance.now() + timeout;
  do {
    if (await check()) return;
    await delay(50);
  } while (performance.now() < end);
  throw Error(description);
}

async function exercise(root, bytes, tags) {
  const dir = path.join(root, 'core');
  await fs.mkdir(dir);
  const videos = [], sockets = new Set(), sent = [], probes = [];
  let socket, core, started, lost, rejoined, bootstrap = 0, joins = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = data => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data }));
    };
    if (url.pathname === '/x/web-interface/nav') {
      bootstrap++;
      return send({ wbi_img: { img_url: '/fixtures/' + 'a'.repeat(32) + '.png', sub_url: '/fixtures/' + 'b'.repeat(32) + '.png' } });
    }
    if (url.pathname.endsWith('/getInfoByRoom')) return send({
      room_info: { room_id: room, uid: 123, live_status: 1, title: 'outage-replay', area_id: 1, parent_area_id: 1 },
      anchor_info: { base_info: { uname: 'offline' } }
    });
    if (url.pathname.endsWith('/getDanmuInfo')) return send({ token: 'mock', host_list: [
      { host: '127.0.0.1', ws_port: server.address().port, wss_port: 0, port: 0 }
    ] });
    if (url.pathname.endsWith('/getRoomPlayInfo')) return send({
      live_status: 1, playurl_info: { playurl: { stream: [{protocol_name: 'http_stream', format: [{
        format_name: 'flv', codec: [{codec_name: 'avc', base_url: '/video.flv', current_qn: 10000, accept_qn: [10000],
          url_info: [{ host: 'http://127.0.0.1:' + server.address().port, extra: '' }]}]
      }]}]}}
    });
    if (url.pathname === '/video.flv') {
      res.writeHead(200, {'Content-Type':'video/x-flv'});
      res.write(bytes.subarray(0, 13));
      if (videos.length) {
        for (const tag of tags) if (tag.ms === 0 && !tag.frame) res.write(tag.data);
      }
      videos.push(res);
      return;
    }
    res.writeHead(404); res.end();
  });
  server.on('upgrade', (request, client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    upgrade(request, client, connected => {
      socket = connected; joins++;
      if (lost && !rejoined) rejoined = performance.now();
    });
  });
  const override = Value => ({HasValue: true, Value});
  const livePort = await listenLocal(server);
  const errors = [];
  try {
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({
      version: 3,
      global: {
        LiveApiHost: override('http://127.0.0.1:' + livePort), DanmakuTransport: override(2),
        TimingCheckInterval: override(180), CuttingMode: override(0), RecordDanmaku: override(true),
        RecordDanmakuFlushInterval: override(0), SaveStreamCover: override(false)
      },
      rooms: [{RoomId: override(room), AutoRecord: override(true)}]
    }));
    const secret = randomBytes(24).toString('hex'), local = 'http://127.0.0.1:' + await availableLocalPort();
    core = spawn(cli, ['run', '--http-bind', local, '--http-basic-user', 'replay', '--http-basic-pass', secret,
      '--enable-file-browser', 'false', dir], {
      cwd: dir, windowsHide: true, stdio: ['ignore','pipe','pipe'],
      env: { HOME: root, TMPDIR: root, TMP: root, TEMP: root, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        DOTNET_ROOT: process.env.DOTNET_ROOT, BREC_SKIP_DISABLE_QUICK_EDIT: '1', BILILIVERECORDER_DISABLE_FILE_LOG: '1', BREC_EPHEMERAL_AUTH: '0' }
    });
    const observe = data => {
      for (const s of String(data).split('\n')) {
        if (/WRN|ERR|FTL/.test(s) && errors.length < 10) errors.push(s.replaceAll(secret, '***').replace(/https?:\/\/\S+/g, '[mock]').slice(0, 200));
      }
    };
    core.stdout.on('data', observe); core.stderr.on('data', observe);
    await until(() => {
      if (core.exitCode !== null) throw Error('CLI exited before the test');
      return videos.length && socket;
    }, 'Fixture did not start');
    assert(bootstrap > 0, 'The mock bootstrap was not called');

    const events = [];
    const schedule = (ms, run) => events.push({ms,run});
    const comment = (label, ms, target = null) => {
      const dispatched = socket?.writable && !socket.destroyed;
      sent.push({label, ms, dispatched: Boolean(dispatched), target});
      if (dispatched) socket.write(frame(5, {cmd:'DANMU_MSG', info:[
        [0,1,25,16777215,Date.now(),0,0,'',0,1], label, [123,'fixture',0,0], [],[],[],[],0
      ]}));
      if (target) probes.push({label, frame:target, ms});
    };
    const first = tags.find(tag => tag.frame).ms;
    for (const {ms, data, frame: picture} of tags) {
      const relative = ms - first;
      if (relative > 41000 || (relative >= 6000 && relative < 10000) || (relative >= 30000 && relative < 34000)) continue;
      schedule(ms, () => {
        const out = relative < 30000 ? videos[0] : videos.at(-1);
        if (!out.destroyed && !out.writableEnded) out.write(data);
        if (picture && [3000, 4000, 12000, 13000, 14000, 26000, 28800, 37000, 39000].includes(relative)) {
          comment('frame-' + relative / 1000, ms, picture);
        }
      });
    }
    // One known hole inside a file, one independent short-lived WS connection loss,
    // then one reconnect of the video stream while chat continues across the hand-off.
    for (const second of [7,8,9]) schedule(second * 1000, () => comment('hole-' + second, second * 1000));
    schedule(15000, () => { lost = performance.now(); socket.destroy(); });
    for (let i = 1; i <= 20; i++) schedule(15000 + i * 500, () => comment('link-' + i, 15000 + i * 500));
    schedule(27200, () => { for (let i = 0; i < 100; i++) comment('burst-' + i, 27200); });
    schedule(30000, () => videos[0].end());
    for (const second of [31,32,33]) schedule(second * 1000, () => comment('switch-' + second, second * 1000));
    started = performance.now();
    let lateMs = 0;
    for (const {ms,run} of events.sort((a,b) => a.ms - b.ms)) {
      const wait = started + ms - performance.now();
      if (wait > 0) await delay(wait);
      lateMs = Math.max(lateMs, performance.now() - started - ms);
      run();
    }
    assert.equal(videos.length, 2, 'The local stream did not reopen exactly once');
    assert(rejoined && joins === 2, 'Chat did not reconnect exactly once');
    const response = await fetch(local + '/api/room/' + room + '/stop', {
      method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from('replay:' + secret).toString('base64'), 'Content-Type':'application/json' },
      body: '{}', signal: AbortSignal.timeout(5000)
    });
    assert(response.ok, 'Fixture stop request failed');
    await until(async () => {
      const files = await recordings(dir);
      return files.length >= 2 && (await Promise.all(files.map(async file =>
        /<\/i>\s*$/.test(await fs.readFile(file.replace(/\.flv$/i, '.xml'), 'utf8'))))).every(Boolean);
    }, 'Fixture XML did not close');
    return {sent, probes, reconnectMs: Math.round(rejoined - lost), maxSchedulerDelayMs: Math.ceil(lateMs), joins, streams: videos.length, bootstrap};
  } catch (err) {
    console.error({mockBootstrap:bootstrap, sockets:joins, videoRequests:videos.length, errors});
    throw err;
  } finally {
    if (core && core.exitCode === null && core.signalCode === null) {
      const stopped = once(core, 'exit');
      stopChild(core);
      await stopped;
    }
    for (const client of sockets) client.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function measure(root, run) {
  const { Store } = await load('store.js');
  const { Ingestor } = await load('ingest.js');
  const { layoutComments } = await load('render-plan.js');
  const store = new Store(path.join(root, 'index')), ingestor = new Ingestor(store);
  try {
    const files = [], frames = new Map(), raw = [];
    for (const video of await recordings(path.join(root,'core'))) {
      const xml = await fs.readFile(video.replace(/\.flv$/i,'.xml'), 'utf8');
      const wall = /start_time="([^"]+)"/.exec(xml)?.[1];
      assert(Number.isFinite(Date.parse(wall)));
      files.push({video,xml,wall});
    }
    files.sort((a,b) => Date.parse(a.wall)-Date.parse(b.wall));
    const session = store.createSession({room, created: files[0].wall});
    for (const {video,xml,wall} of files) {
      const start = (Date.parse(wall) - Date.parse(files[0].wall))/1000;
      const source = store.addSource(session.id, video, start, wall, true);
      for (const tag of parseFlv(await fs.readFile(video))) if (tag.frame) {
        if (!frames.has(tag.frame)) frames.set(tag.frame, []);
        frames.get(tag.frame).push({local: seconds(tag.ms), id: source.id, start});
      }
      for (const match of xml.matchAll(/<d\s+([^>]+)>([^<]+)<\/d>/g)) raw.push({
        label:match[2], time: Number(/\bp="([^,]+)/.exec(match[1])?.[1]), state: /\bcb="([^"]+)"/.exec(match[1])?.[1]
      });
    }
    for (let n = 0; n < 10; n++) await ingestor.tick();
    assert.equal(store.get('SELECT count(*) AS n FROM sources WHERE error<>? OR closed<>2', '').n, 0);
    const rows = store.all('SELECT d.id,d.text AS label,d.time-s.start AS time,d.source,d.type FROM danmaku d JOIN sources s ON s.id=d.source');
    const markers = run.probes.map(({label,frame}) => {
      const found = frames.get(frame);
      assert.equal(found?.length, 1, 'Expected one unique matching output picture for ' + label);
      const rawAt = raw.find(v=>v.label===label)?.time;
      const row = rows.find(v=>v.label===label && v.source===found[0].id);
      return {label, frameSec:found[0].local, rawSec:rawAt, indexSec:row && +row.time.toFixed(3),
        deltaSec:row ? +(row.time-found[0].local).toFixed(3) : null};
    });
    const groups = {};
    const layout = layoutComments(store.all('SELECT * FROM danmaku ORDER BY time,id')).map(m=>({label:m.text}));
    const marked = markers.filter(m=>m.deltaSec!==null);
    for (const prefix of ['frame-', 'hole-', 'link-', 'burst-', 'switch-']) {
      const group = values => values.filter(v=>v.label.startsWith(prefix));
      groups[prefix.slice(0,-1)] = {
        produced:group(run.sent).length, sentOnOpenSocket:group(run.sent).filter(v=>v.dispatched).length,
        saved:group(raw).length, bridgeMarked:group(raw).filter(v=>v.state==='gap').length, indexed:group(rows).length,
        gapArchived:group(rows).filter(v=>v.type==='cb-gap').length, inOverlayLayout:group(layout).length,
      };
    }
    const summary = {
      scenario:'synthetic FLV gap [6,10), WS disconnected at 15s, 100 comments at 27.2s, FLV reconnect [30,34)',
      version:execFileSync(cli, ['--version'], {encoding:'utf8'}).trim(),
      coreSha256:hash(binary), mockBootstrapCount:run.bootstrap, videoRequests:run.streams, chatJoins:run.joins,
      schedulerMaxLateMs:run.maxSchedulerDelayMs, reconnectMs:run.reconnectMs, groups, markers,
      markersMeasured:marked.length, maxAbsErrorSec:marked.length ? Math.max(...marked.map(m=>Math.abs(m.deltaSec))) : null,
      fileDurations:store.all('SELECT duration FROM sources ORDER BY start').map(v=>v.duration),
      clockAnchors:files.reduce((sum,v)=>sum+(v.xml.match(/<cbclock\s/g)||[]).length,0),
      xmlMessages:raw.length, uniqueXmlMessages:new Set(raw.map(v=>v.label)).size, indexed:rows.length
    };
    return summary;
  } finally { ingestor.stop(); store.close(); }
}

const bytes = synthesize();
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'caibao-live-fixture-'));
try {
  const run = await exercise(root, bytes, parseFlv(bytes));
  // Keep only generated media, XML and the send schedule for reproducible re-indexing.
  // No user data, auth material, logs, cookies or live endpoints go into the report.
  await fs.mkdir(output, {recursive:true});
  const captured = path.join(output, 'fixture');
  await fs.mkdir(captured);
  const items = await recordings(path.join(root, 'core'));
  for (const file of items) {
    const base = path.basename(file, '.flv');
    for (const ext of ['.flv','.xml']) {
      await fs.copyFile(path.join(path.dirname(file),base+ext),path.join(captured,base+ext));
    }
  }
  await fs.writeFile(path.join(captured, 'schedule.json'), JSON.stringify(run,null,2)+'\n', {flag:'wx'});
  const summary = await measure(root, run);
  summary.inputSha256 = hash(bytes);
  await fs.writeFile(path.join(output, 'metrics.json'), JSON.stringify(summary,null,2)+'\n', {flag:'wx'});
  console.log(JSON.stringify(summary,null,2));
  assert.equal(summary.uniqueXmlMessages, summary.xmlMessages, 'Duplicate messages in saved XML');
  assert.equal(summary.fileDurations.length, 2);
  if (process.env.CAIBO_VERIFY_NEW_CLOCK === '1') {
    assert(summary.clockAnchors > 0);
    assert.equal(summary.markersMeasured, 9);
    assert(summary.maxAbsErrorSec <= 0.5);
    for (const name of ['switch', 'hole']) {
      assert.equal(summary.groups[name].gapArchived,3);
      assert.equal(summary.groups[name].inOverlayLayout,0);
    }
    assert.equal(summary.groups.burst.saved,100);
    assert.equal(summary.groups.burst.indexed,100);
    assert(summary.reconnectMs < 3000);
  }
} finally { await fs.rm(root, {recursive:true,force:true}); }
