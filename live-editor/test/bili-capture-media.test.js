import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { tags } from '../server/storage-files.js';
import { FLV_HEADER, retime } from '../server/flv-clock.js';
import { CaptureFlv, CaptureTimeline } from '../server/bili-capture-flv.js';
import { CaptureRoom } from '../server/bili-capture-room.js';
import { CaptureFiles, overlapFrames } from '../server/bili-capture-files.js';
import { initialInput, probeBackup } from '../server/bili-capture-input.js';
import { captureBroadcast } from '../server/bili-capture-switch.js';
import { BiliCaptureApi } from '../server/bili-capture-api.js';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const command = (...args)=>execFileSync(ffmpeg,['-nostdin','-loglevel','error',...args],{windowsHide:true});
const encode = size=>command('-f','lavfi','-i','testsrc2=size='+size+':rate=20','-f','lavfi','-i','sine=sample_rate=48000',
  '-threads','1','-t','2','-c:v','libx264','-bf','0','-g','20','-sc_threshold','0','-c:a','aac','-f','flv','pipe:1');
const demo = encode('192x108');
const ordered = tags(demo.subarray(13),Infinity,false).items;
const headers = ordered.filter(t=>t[0]!==18 && t[12]===0);
const first = ordered.find(t=>t[0]===9 && t[12]===1);
const prefix = Buffer.concat([FLV_HEADER,...headers]);
const routes = ['A','B','C'].map(key=>({key,quality:10000}));
const signal = AbortSignal.timeout(30000);
const media = buf=>tags(buf.subarray(13),Infinity,false).items.filter(t=>[8,9].includes(t[0]) && t[12]===1);
const payloads = buf=>media(buf).map(t=>t.subarray(11,-4));

async function rootFolder(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'capture-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:3}));
  return root;
}

test('FLV arbitrary read boundaries preserve every AVC/AAC packet and do not rewrite the reference',()=>{
  const parser = new CaptureFlv(), frames = [];
  for (let i=0;i<demo.length;i++) frames.push(...parser.feed(demo.subarray(i,i+1)));
  assert.deepEqual(frames.map(f=>f.tag),media(demo));
  assert.equal(frames.find(f=>f.tag[0]===9).key,true);
  assert.equal(frames.filter(f=>f.key).length,2);
  assert.equal(new Set(frames.map(f=>f.epoch)).size,1);
});

test('FLV rejects truncated or malformed data, keeps a complete prefix and requires an actual IDR',()=>{
  assert.throws(()=>new CaptureFlv().feed(Buffer.alloc(13)),/FLV/);
  const bad = Buffer.from(first);
  bad[bad.length-1] ^= 1;
  assert.throws(()=>new CaptureFlv().feed(Buffer.concat([demo,bad])),error=>error.frames.length===media(demo).length);
  const p = Buffer.from(ordered.find(t=>t[0]===9 && t[12]===1 && t[11]>>4===2));
  p[11]=0x17;
  const parser = new CaptureFlv();
  assert.deepEqual(parser.feed(Buffer.concat([prefix,p,first.subarray(0,-1)])),[]);
  assert.equal(parser.feed(first.subarray(-1))[0].key,true);
  const invalid = Buffer.from(first);
  invalid[11]=0x1c;
  assert.throws(()=>new CaptureFlv().feed(Buffer.concat([prefix,invalid])),/FLV/);
});

test('both track clocks must confirm a gap and an ordinary catch-up is never compressed',()=>{
  const f = (kind,time,at=time)=>({tag:[kind],time,at});
  for (const expected of [0,4000]) {
    const clock = new CaptureTimeline();
    const before = clock.feed([f(9,0),f(8,0),f(8,20),f(9,40),f(8,40)]);
    assert(before.every(frame=>frame.trim===0));
    const after = clock.feed([f(9,80+expected,4080),f(8,60+expected,4060)]);
    assert.equal(after.length,2);
    assert(after.every(frame=>frame.trim===expected));
  }
  const clock = new CaptureTimeline();
  clock.feed([f(9,0),f(8,0),f(8,20),f(9,40),f(8,40)]);
  assert.deepEqual(clock.feed([f(9,4080)]),[]);
  assert(clock.feed([f(8,60)]).every(frame=>frame.trim===0));
});

test('a delayed batch before a two-track hole keeps the real receipt time and never trims a backlog',()=>{
  const pair=(time,at=time)=>[9,8].map(kind=>({tag:[kind],time,at}));
  for (const order of ['video','audio']) {
    const timeline = new CaptureTimeline();
    for (let ms=0;ms<=5960;ms+=40) {
      const batch=timeline.feed(pair(ms,ms<5680?ms:6740));
      assert(batch.every(frame=>frame.trim===0));
    }
    const after=pair(10000);
    if (order==='audio') after.reverse();
    const frames=timeline.feed(after);
    assert.equal(frames.length,2);
    assert(frames.every(frame=>frame.trim===4000 && frame.at===10000));
    assert.equal(frames.find(frame=>frame.tag[0]===9).priorDelay,780);
  }
  for (const [time,arrival,trim] of [[6000,10000,0],[10000,9000,0],[10000,10900,4000],[10000,11500,0]]) {
    const timeline = new CaptureTimeline();
    timeline.feed([...pair(5880),...pair(5920),...pair(5960,6740)]);
    const frames=timeline.feed(pair(time,arrival)).concat(timeline.flush());
    assert.equal(frames.length,2);
    assert(frames.every(frame=>frame.trim===trim && frame.priorDelay===undefined));
  }
});

test('FLV wrapping timestamps stay monotonic, a reset needs a fresh IDR',()=>{
  const parser = new CaptureFlv();
  const frames = parser.feed(Buffer.concat([prefix,retime(first,2**32-28),retime(first,12),retime(first,52)]));
  assert.deepEqual(frames.map(f=>f.time),[2**32-28,2**32+12,2**32+52]);
  assert.equal(new Set(frames.map(f=>f.epoch)).size,1);
  const fresh = new CaptureFlv();
  const result = fresh.feed(Buffer.concat([prefix,retime(first,6500),retime(first,0)]));
  assert.notEqual(result[0].epoch,result[1].epoch);
});

test('handoff compares exact video and audio bytes before suppressing a duplicate suffix',()=>{
  const frames = new CaptureFlv().feed(demo);
  const sample = frames.slice(frames.findIndex(f=>f.key));
  const tail = sample.slice(0,24);
  assert.equal(overlapFrames(tail,sample),24);
  for (const type of [8,9]) {
    const candidate = sample.map(f=>({...f,tag:Buffer.from(f.tag)}));
    candidate.find(f=>f.tag[0]===type).tag[15] ^= 1;
    assert.equal(overlapFrames(tail,candidate),0);
  }
  assert.equal(overlapFrames(tail,tail),0);
});

test('a measured slow append survives intervening fast writes and multiple worker reports',async t=>{
  const root=await rootFolder(t),progress={bytes:0,mediaMs:0,slowWriteAt:0,slowWriteMs:0};
  let delta=0;
  const clock=performance.now.bind(performance),open=fs.open.bind(fs);
  t.mock.method(performance,'now',()=>clock()+delta);
  t.mock.method(fs,'open',async(file,...args)=>{
    const handle=await open(file,...args);
    if(String(file).endsWith('.flv')){
      const write=handle.write.bind(handle);
      handle.write=async(...params)=>{delta=850;return write(...params);};
    }
    return handle;
  });
  const writer=new CaptureFiles({root,room:{roomId:42},sessionId:'clock',signal,
    permit:async()=>{},progress,emit:()=>{},report:()=>{}});
  try{
    await writer.write(new CaptureFlv().feed(demo));
    const poll=()=>CaptureRoom.prototype.writerSample.call({id:42,task:{id:'clock',progress}}).sample;
    const first=poll(),second=poll();
    assert.ok(first.writeLatencyMs>=850);
    assert.ok(second.slowWriteMs>=850&&second.slowWriteAt>0);
    assert.ok(second.writerSampledAt>=second.slowWriteAt);
  }finally{await writer.close();}
});

test('writer splits a resolution change, closes XML, preserves bytes and yields two independently decodable originals',async t=>{
  const root=await rootFolder(t),events=[],progress={bytes:0,mediaMs:0};
  const writer = new CaptureFiles({root,room:{roomId:42,name:'名<&',title:'标题'},sessionId:'writer',signal,
    permit:async()=>{},progress,emit:(type,event)=>events.push({type,...event}),report:()=>{}});
  const other = encode('160x90');
  const frames = new CaptureFlv().feed(Buffer.concat([demo,other.subarray(13)]));
  try { await writer.write(frames); }
  finally { await writer.close(); }
  assert.deepEqual(events.map(e=>e.type),['FileOpening','FileClosed','FileOpening','FileClosed']);
  for (const [event,reference] of [[events[1],demo],[events[3],other]]) {
    const file=path.join(root,'originals',event.RelativePath);
    const saved = await fs.readFile(file);
    assert.equal(saved.length,event.FileSize);
    assert.deepEqual(payloads(saved),payloads(reference));
    const xml = await fs.readFile(file.replace(/\.flv$/,'.xml'),'utf8');
    assert.match(xml,/名&lt;&amp;/);
    assert.match(xml,/<cbclock at=/);
    assert.match(xml,/<\/i>\s*$/);
    command('-xerror','-i',file,'-f','null','-');
  }
  assert.equal(progress.bytes,events[1].FileSize+events[3].FileSize);
});

for (const format of ['fmp4','mpegts']) test('Bilibili '+format+' HLS is remuxed using the editor FFmpeg path', async t=>{
  const root = await rootFolder(t);
  // Use playlist-relative segment names on both platforms. A Windows
  // drive prefix is not a valid network URI in an HLS manifest.
  execFileSync(ffmpeg,['-nostdin','-loglevel','error','-f','lavfi','-i','testsrc2=size=192x108:rate=20',
    '-f','lavfi','-i','sine=sample_rate=48000','-t','3',
    '-threads','1','-c:v','libx264','-g','20','-sc_threshold','0','-c:a','aac','-f','hls','-hls_time','1',
    '-hls_playlist_type','vod','-hls_segment_type',format,'index.m3u8'],{cwd:root,windowsHide:true});
  let initial=true;
  const api = new BiliCaptureApi({ffmpeg, request:async (url,options)=>{
    assert.equal(new Headers(options.headers).get('cookie'),null);
    const filename=path.basename(new URL(url).pathname);
    const bytes=await fs.readFile(path.join(root,filename));
    if (filename!=='index.m3u8') return new Response(bytes);
    const playlist=bytes.toString().replace('TYPE:VOD','TYPE:EVENT');
    if (!initial) return new Response(playlist);
    initial=false;
    const lines=playlist.split('\n');
    return new Response(lines.slice(0,lines.findIndex(v=>v && !v.startsWith('#'))+1).join('\n'));
  }});
  api.setCookie('SESSDATA=fixture-only');
  const frames = [];
  await captureBroadcast({api,id:1,routes:[{key:'hls',quality:80,hls:true,url:'https://test.bilivideo.com/index.m3u8'}],
    signal,destination:{write:async batch=>frames.push(...batch)},confirm:async()=>false});
  assert.equal(frames.filter(f=>f.tag[0]===9).length,60);
  assert.ok(frames.filter(f=>f.tag[0]===8).length>125);
});

test('a backup with a header or a cached burst only cannot win, another CDN may take over',async()=>{
  let closed=0;
  const api={open:async(_,route)=>new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(route.key==='B' ? prefix : demo.subarray(0,Math.round(demo.length/2)));
      if (route.key==='C') setTimeout(()=>controller.enqueue(demo.subarray(Math.round(demo.length/2))),120);
    },
    cancel(){closed++;},
  }))};
  const probe = probeBackup(api,1,routes,routes[0],signal,true,{staggerMs:10,budgetMs:1500});
  const picked = await probe.take();
  try { assert.equal(picked?.route.key,'C'); assert.equal(closed,1); }
  finally { await picked?.close(); await probe.close(); }
  assert.equal(closed,2);
  const stale = probeBackup({open:async()=>new Response(demo)},1,routes,routes[0],signal,true,{staggerMs:1});
  assert.equal(await stale.take(),undefined);
});

test('stop during backup aborts all pending readers and no network retry escapes the signal',async()=>{
  const end = new AbortController();
  let readers=0, cancelled=0;
  const api = {open:async()=>new Response(new ReadableStream({
    start(controller){ readers++;controller.enqueue(prefix); },
    cancel(){ cancelled++; },
  }))};
  const trial = probeBackup(api,1,routes,routes[0],end.signal,true,{staggerMs:10});
  await delay(60);
  end.abort();
  await trial.close();
  assert.equal(readers,2);
  assert.equal(readers,cancelled);
});

test('unsupported first route and truncated final packet cannot poison an otherwise healthy fallback',async()=>{
  const calls = [];
  const api = {open:async(_,route)=>{
    calls.push(route.key);
    return new Response(route.key==='A'?prefix:demo.subarray(0,-10));
  }};
  const input = await initialInput(api,1,routes,signal);
  try {
    assert.deepEqual(calls,['A','B']);
    assert.deepEqual(input.frames.map(f=>f.tag),media(demo));
  } finally { await input.close(); }
});

test('a complete first epoch is retained when the next epoch arrived in the same network read', async()=>{
  const other=encode('160x90');
  const joined=Buffer.concat([demo,other.subarray(13)]);
  const api={open:async()=>new Response(joined)};
  const input=await initialInput(api,1,routes,signal);
  try {
    assert.equal(new Set(input.frames.map(frame=>frame.epoch)).size,2);
    assert.deepEqual(input.frames.map(frame=>frame.tag),[...media(demo),...media(other)]);
  } finally { await input.close(); }
});

test('an unwritable first group never announces a header-only source and never arms a posting job', async t=>{
  const root=await rootFolder(t);
  const events=[];
  const writer=new CaptureFiles({root,room:{roomId:42},sessionId:'fixture',signal,permit:async()=>{},
    progress:{bytes:0,mediaMs:0},emit:type=>events.push(type),report:()=>{},
    spaceGuard:{due:()=>true,async check(written){
      if (written) throw Object.assign(Error('quota'),{code:'EDQUOT'});
    }}});
  await assert.rejects(writer.write(new CaptureFlv().feed(demo)),{code:'EDQUOT'});
  await writer.close();
  assert.deepEqual(events,[]);
  assert.deepEqual(await fs.readdir(path.join(root,'originals','42')),[]);
});

test('a blocked original append keeps reading only the chosen direct input, preserving tags and their receipt time',async()=>{
  const expected=new CaptureFlv().feed(demo).map(f=>f.tag);
  const split=Math.floor(demo.length/2);
  for(const hls of [false,true]){
    let at=0,pulls=0,first=true,releaseAt;
    const end=Promise.withResolvers();
    const body=new ReadableStream({pull(c){
      pulls++;
      if(at===demo.length){c.close();end.resolve();return;}
      const next=at===0?split:Math.min(demo.length,at+2048);
      c.enqueue(demo.subarray(at,next));at=next;
    }},{highWaterMark:0});
    const progress={bytes:0,mediaMs:0},output=[];
    const destination={progress,write:async frames=>{
      if(first){
        first=false;
        progress.inFlightWriteSince=Date.now()-300;
        if(!hls)await end.promise;
        else {await delay(40);assert.equal(pulls,1);}
        assert.equal(progress.bytes,0);assert.equal(progress.mediaMs,0);
        releaseAt=performance.now();progress.inFlightWriteSince=null;
      }else if(!hls)assert.ok(frames.every(f=>f.at<=releaseAt));
      output.push(...frames.map(f=>f.tag));
    }};
    await captureBroadcast({api:{open:async()=>({body})},id:1,routes:[{key:'main',quality:80,hls}],
      signal:AbortSignal.timeout(5000),destination,confirm:async()=>false,timing:{tickMs:5,warmMs:100}});
    assert.deepEqual(output,expected);assert.equal(body.locked,false);
    if(hls)assert.equal(progress.peakQueuedInputBytes,undefined);
    else {assert.equal(progress.peakQueuedInputBytes,demo.length-split);assert.equal(progress.queuedInputBytes,0);}
  }
});
