import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { RenderPipeline, renderBlocks, frameSpan } from '../server/render-plan.js';
import { Media } from '../server/media.js';

const workDir = path.resolve('synthetic-render-workspace');
const hardware = { id: 'h264_amf', label: 'test GPU', hardware: true };
const software = { id: 'libx264', label: 'test CPU', hardware: false, threads: 2 };
const source = { id: 'source', session: 'session', start: 0, duration: 180, closed: 2 };
const spans = count => Array.from({ length: count }, (_, index) => ({ source, from: index * 10, to: (index + 1) * 10 }));
function fixture(encoder = hardware, duration = 180) {
  const item = { ...source, duration };
  const media = { store: {}, closed: false, renderCache: {
    acquire: async () => null,
    build: () => assert.fail('foreground exports must never build quota-limited cache'),
  } };
  const pipeline = new RenderPipeline(media, () => '');
  pipeline.spec = async (_plan, block) => ({ startMs: block.startMs, endMs: block.endMs });
  pipeline.inspect = async () => ({ encodingSignature: 'compatible-video' });
  const plan = { profile: { encoder }, blocks: renderBlocks([item]), sources: [item] };
  return { pipeline, media, plan, source: item };
}
function abortableWait(signal) {
  return new Promise(resolve => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', resolve, { once: true });
  });
}

for (const encoder of [hardware, software]) {
  test(`${encoder.hardware ? '硬件最多两路' : '软件串行'}：完成乱序也按时间顺序返回成片`, { timeout: 3000 }, async () => {
    const { pipeline, plan } = fixture(encoder);
    let active = 0, peak = 0;
    const completed = [];
    pipeline.renderVideo = async (_plan, _source, from) => {
      active++; peak = Math.max(peak, active);
      try { await delay(from === 0 ? 30 : 2); completed.push(from); }
      finally { active--; }
    };
    const result = await pipeline.renderForegroundParts(plan, spans(4), workDir);
    assert.equal(peak, encoder.hardware ? 2 : 1);
    assert.equal(active, 0);
    assert.deepEqual(result.files, spans(4).map((_, index) => ({ file: path.join(workDir, `part-${index}.mp4`), duration: 10 })));
    assert.equal(result.reused, 0);
    if (encoder.hardware) assert.notEqual(completed[0], 0);
    else assert.deepEqual(completed, [0, 10, 20, 30]);
  });
}

test('并行首次失败会 abort 兄弟并等待其 settle，再使用同一 GPU 串行重试', { timeout: 3000 }, async () => {
  const { pipeline, plan } = fixture();
  let calls = 0, active = 0, siblingSettled = false, serialPeak = 0, startSibling;
  const siblingStarted = new Promise(resolve => { startSibling = resolve; });
  const serialStarts = [];
  pipeline.renderVideo = async (seenPlan, _source, from, _to, _file, { signal }) => {
    const attempt = ++calls; active++;
    assert.equal(seenPlan.profile.encoder, hardware);
    try {
      if (attempt === 1) { await siblingStarted; throw new Error('GPU session busy'); }
      if (attempt === 2) {
        startSibling(); await abortableWait(signal); assert.equal(signal.aborted, true);
        await delay(20); siblingSettled = true;
        throw Object.assign(new Error('sibling canceled'), { name: 'AbortError' });
      }
      assert.equal(siblingSettled, true, 'retry must wait for the canceled sibling');
      serialPeak = Math.max(serialPeak, active); serialStarts.push(from); await delay(1);
    } finally { active--; }
  };
  const result = await pipeline.renderForegroundParts(plan, spans(3), workDir);
  assert.equal(result.serialRetry, true);
  assert.equal(calls, 5); assert.equal(active, 0); assert.equal(serialPeak, 1);
  assert.deepEqual(serialStarts, [0, 10, 20]);
  assert.deepEqual(result.files.map(item => path.basename(item.file)), ['part-0.mp4', 'part-1.mp4', 'part-2.mp4']);
});

test('同 GPU 串行重试仍失败时标记 hardwareEncoderFailure', { timeout: 3000 }, async () => {
  const { pipeline, plan } = fixture();
  let calls = 0, startSibling, settled = false;
  const siblingStarted = new Promise(resolve => { startSibling = resolve; });
  const serialError = new Error('serial GPU failure');
  pipeline.renderVideo = async (_plan, _source, _from, _to, _file, { signal }) => {
    const attempt = ++calls;
    if (attempt === 1) { await siblingStarted; throw new Error('parallel GPU failure'); }
    if (attempt === 2) { startSibling(); await abortableWait(signal); await delay(10); settled = true; throw new Error('aborted sibling'); }
    assert.equal(settled, true); throw serialError;
  };
  await assert.rejects(pipeline.renderForegroundParts(plan, spans(2), workDir), error => error === serialError && error.hardwareEncoderFailure === true);
  assert.equal(calls, 3);
});

test('服务关闭导致 worker 失败后不再启动串行重试', { timeout: 3000 }, async () => {
  const { pipeline, plan, media } = fixture();
  let calls = 0, siblingSettled = false;
  pipeline.renderVideo = async (_plan, _source, _from, _to, _file, { signal }) => {
    if (++calls === 1) { await delay(5); media.closed = true; throw new Error('service closed'); }
    await abortableWait(signal); await delay(10); siblingSettled = true; throw new Error('sibling stopped');
  };
  await assert.rejects(pipeline.renderForegroundParts(plan, spans(3), workDir), /closed/);
  assert.equal(calls, 2); assert.equal(siblingSettled, true);
});

test('前台只 acquire 已有缓存，不调用 build 或申请额度，并保留命中块的 60 秒边界', async () => {
  const { pipeline, media, plan, source } = fixture(hardware, 125);
  const acquired = [], leases = [];
  const cached = { file: 'cached-first-minute.mp4', release: async () => {} };
  media.renderCache.quotaBytes = 0;
  media.renderCache.acquire = async spec => { acquired.push(spec.startMs); return spec.startMs === 0 ? cached : null; };
  const parts = await pipeline.foregroundParts(plan, [{ source, from: 0, to: 125 }], leases);
  assert.deepEqual(acquired, [0, 60000, 120000]);
  assert.deepEqual(parts.map(part => [part.from, part.to]), [[0, 60], [60, 120], [120, 125]]);
  assert.equal(parts[0].cached, true); assert.equal(parts[0].file, cached.file);
  assert.deepEqual(leases, [cached]);
  const rendered = [];
  pipeline.renderVideo = async (_plan, _source, from, to) => { rendered.push([from, to]); };
  const result = await pipeline.renderForegroundParts(plan, parts, workDir);
  assert.deepEqual(rendered, [[60, 120], [120, 125]]);
  assert.equal(result.files[0].file, cached.file); assert.equal(result.reused, 1);
});

test('only the current checked clip may populate canonical cache blocks during a manual export', () => {
  const target = {scope:'selection',paused:0,generation:1};
  const edit = {revision:7,ranges:[{start:29,end:67},{start:76,end:88,selected:false}]};
  const job = {session:'s',scope:'clips',mode:'dual',revision:7,ranges:[{start:60,end:66}]};
  let row = target, recording = false;
  const media = {preparation:{enabled:true,row:()=>row},isRecording:()=>recording,store:{edit:()=>edit}};
  const policy = changes => Media.prototype.selectedExportPreparation.call(media,{...job,...changes});
  const active = policy();
  assert.equal(active(),true);
  for (const changes of [{autoPost:true},{processingRecovery:{}},{scope:'full'},{mode:'clean'},{gifts:[{}]},
    {revision:6},{ranges:[{start:62,end:68}]},{ranges:[{start:76,end:88}]}]) assert.equal(policy(changes),null);
  media.preparation.enabled = false;assert.equal(active(),false);assert.equal(policy(),null);
  media.preparation.enabled = true;recording = true;assert.equal(active(),false);assert.equal(policy(),null);
  recording = false;
  row = {...target,paused:1};assert.equal(active(),false);assert.equal(policy(),null);
  row = {...target,scope:'full'};assert.equal(active(),false);assert.equal(policy(),null);
  row = {...target,generation:2};assert.equal(active(),false);
  row = null;assert.equal(active(),false);assert.equal(policy(),null);
});

test('selected cold export acquires just the covering block and retains the original cut', async () => {
  const {pipeline,media,plan,source} = fixture(software);
  const signal = new AbortController().signal, starts = [], leases = [];
  media.exportSignal = () => signal;
  media.store.edit = () => ({});
  pipeline.describe = async () => ({...plan});
  const full = {file:'selected-minute.mp4',release:async()=>{}};
  pipeline.acquire = async (_plan,block,options) => {
    starts.push([block.startMs,block.endMs]);assert.equal(options.signal,signal);
    assert.equal(options.canPublish(),true);return full;
  };
  const parts = await pipeline.foregroundParts(plan,[{source,from:60,to:120}],leases,()=>true);
  assert.deepEqual(starts,[[60000,120000]]);assert.deepEqual(leases,[full]);
  assert.deepEqual(parts.map(p=>[p.from,p.to,p.file]),[[60,120,full.file]]);
  pipeline.describe = async () => ({...plan,fresh:true});
  pipeline.spec = async p => ({assHash:p.fresh?'whole-block-labels':'frozen-clip-labels'});
  const changed = await pipeline.foregroundParts(plan,[{source,from:63,to:71}],[],()=>true);
  assert.equal(starts.length,1);assert.ok(changed.every(p=>!p.cached));
});

test('a cache space refusal falls back without repeated reservations or hiding export cancellation', async () => {
  const {pipeline,media,plan,source} = fixture(software);
  media.exportSignal = () => undefined;media.assertExportActive = () => {};
  media.store.edit = () => ({});pipeline.describe = async () => ({...plan});
  let attempts = 0;
  pipeline.acquire = async () => { attempts++;throw Object.assign(new Error('reserved for recording'),{code:'PREP_SPACE'}); };
  const parts = await pipeline.foregroundParts(plan,[{source,from:50,to:125}],[],()=>true);
  assert.equal(attempts,1);assert.ok(parts.every(p=>!p.cached));assert.equal(parts[0].from,50);assert.equal(parts.at(-1).to,125);
  media.assertExportActive = () => { throw Object.assign(new Error('cancelled'),{code:'EXPORT_CANCELLED'}); };
  await assert.rejects(pipeline.foregroundParts(plan,[{source,from:60,to:120}],[],()=>true),{code:'EXPORT_CANCELLED'});
});

test('冷缓存 65 秒均分为两段 32.5 秒，非整秒边界仍严格按 60 帧对齐', async () => {
  const { pipeline, plan, source } = fixture(hardware, 100), leases = [];
  const parts = await pipeline.foregroundParts(plan, [{ source, from: 0, to: 65 }], leases);
  assert.deepEqual(parts.map(part => [part.from, part.to]), [[0, 32.5], [32.5, 65]]);
  assert.deepEqual(parts.map(part => frameSpan(part.from, part.to).frames), [1950, 1950]);
  assert.equal(leases.length, 0);
  const fractional = await pipeline.foregroundParts(plan, [{ source, from: 10.007, to: 75.019 }], []);
  const expected = frameSpan(10.007, 75.019);
  assert.equal(fractional[0].from, expected.from);
  assert.equal(fractional.at(-1).to, expected.to);
  assert.equal(fractional[0].to, fractional[1].from);
  assert.equal(fractional.reduce((sum, part) => sum + frameSpan(part.from, part.to).frames, 0), expected.frames);
  for (const part of fractional) for (const edge of [part.from, part.to]) assert.ok(Math.abs(edge * 60 - Math.round(edge * 60)) < 1e-8);
});

function exportFixture({ encoder = hardware, duration = 65, mode = 'danmaku', ready = false, renderError } = {}) {
  const calls = { renderer: 0, renderSelections: [], legacy: [], ready: 0, releases: 0 };
  const job = { id: 'job', session: 'session', scope: 'clips', mode,
    ranges: [{ start: 0, end: duration }], outputRoot: workDir, output: { file: path.join(workDir, 'final.mp4') } };
  const media = {
    closed: false, exportEncoder: Promise.resolve(encoder),
    exportContext: new AsyncLocalStorage(), exportOperations: new Map(),
    assertSessionAvailable() {},
    store: { sources: () => [source], session: () => ({ status: 'finished' }), get: () => ({ time: 0 }), run() {} },
    probeSource: async () => ({}),
    renderCache: { hasReady: async () => { calls.ready++; return ready; } },
    renderer: { exportJob: async (_job, selected, _plan, options) => {
      calls.renderer++;calls.renderSelections.push({selected,options});
      if(options?.cpuCheckpoints){assert.equal(selected.hardware,false);return 'cpu-renderer.mp4';}
      assert.equal(selected, encoder);if(renderError)throw renderError;return 'renderer.mp4';
    } },
    encodeJob: async (_job, selected) => { calls.legacy.push(selected); return 'legacy.mp4'; },
    releaseReservation: async () => { calls.releases++; },
  };
  Object.setPrototypeOf(media, Media.prototype);
  return { media, job, calls, run: () => Media.prototype.exportJob.call(media, job) };
}

for (const mode of ['danmaku', 'dual']) {
  test(`冷缓存且硬件 ${mode} 导出达到 60 秒时进入前台 renderer`, async () => {
    const f = exportFixture({ mode, duration: 60 });
    assert.equal(await f.run(), 'renderer.mp4');
    assert.equal(f.calls.renderer, 1); assert.equal(f.calls.legacy.length, 0);
    assert.equal(f.calls.ready, 0); assert.equal(f.calls.releases, 1);
  });
}
for (const variant of [{ name: '短片', duration: 59.99 }, { name: '硬件纯净版', mode: 'clean' }, {name:'软件短片',encoder:software,duration:59.99}]) {
  test(`冷缓存${variant.name}保持常规导出`, async () => {
    const f = exportFixture(variant);
    assert.equal(await f.run(), 'legacy.mp4'); assert.equal(f.calls.renderer, 0);
    assert.equal(f.calls.legacy.length, 1); assert.equal(f.calls.releases, 1);
  });
}

for(const mode of ['danmaku','dual','clean'])test(`冷缓存 CPU ${mode} 长导出进入有检查点的前台流程`,async()=>{
  const f=exportFixture({encoder:software,mode,duration:60});
  assert.equal(await f.run(),'cpu-renderer.mp4');assert.equal(f.calls.renderer,1);assert.equal(f.calls.legacy.length,0);
  assert.equal(f.calls.renderSelections[0].options.cpuCheckpoints,true);assert.equal(f.calls.releases,1);
});

test('已经完成编码的 savePending 错误不会回退重编码', async () => {
  const error = Object.assign(new Error('destination unavailable'), { savePending: true, hardwareEncoderFailure: true });
  const f = exportFixture({ renderError: error });
  await assert.rejects(f.run(), seen => seen === error);
  assert.equal(f.calls.renderer, 1); assert.equal(f.calls.legacy.length, 0);
  assert.equal(f.job.encoderFallback, undefined); assert.equal(f.calls.releases, 1);
});

test('renderer 的 hardwareEncoderFailure 触发 CPU 分块导出', async () => {
  const f = exportFixture({ renderError: Object.assign(new Error('GPU unavailable'), { hardwareEncoderFailure: true }) });
  assert.equal(await f.run(), 'cpu-renderer.mp4'); assert.equal(f.calls.renderer, 2);
  assert.equal(f.calls.legacy.length, 0); assert.equal(f.calls.renderSelections[1].selected.hardware, false);
  assert.equal(f.calls.renderSelections[1].selected.id, 'libx264');assert.equal(f.calls.renderSelections[1].options.cpuCheckpoints,true); assert.equal(f.job.encoderFallback, true);
  assert.equal((await f.media.exportEncoder).id, 'libx264');
});

test('after recording stops, manual hardware export resumes two workers on measured headroom without repeating completed blocks',async()=>{
  const {media,pipeline,plan}=fixture(),calls=[];
  let recording=true,active=0,peak=0;
  media.isRecording=()=>recording;
  media.livePreparationResources=async()=>({supported:true,source:'windows-native',sampledAt:Date.now(),
    cores:8,cpuUsage:.4,acPower:true,lowPowerMode:false,totalMemoryBytes:16*1024**3,availableMemoryBytes:5*1024**3});
  pipeline.renderVideo=async(_plan,_source,from)=>{
    peak=Math.max(peak,++active);calls.push(from);
    if(recording)assert.equal(active,1);
    await delay(5);recording=false;active--;
  };
  const result=await pipeline.renderForegroundParts(plan,spans(5),workDir);
  assert.deepEqual(calls.toSorted((a,b)=>a-b),[0,10,20,30,40]);
  assert.equal(peak,2);assert.equal(result.workers,2);assert.equal(result.files.length,5);
});
