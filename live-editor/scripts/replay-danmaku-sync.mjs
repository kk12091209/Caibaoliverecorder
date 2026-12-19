#!/usr/bin/env node
// Node 24+. Run with one local daily log path. Never read real XML/FLV or use a live room.
// The December incident has no packet trace. Test two competing clock histories with the
// same measured durations, using the actual XML reader, SQLite store and layout filter.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/store.js';
import { Ingestor } from '../server/ingest.js';
import { CHAT_RATE_SETTING } from '../server/chat-rules.js';
import { layoutComments, visibleComments } from '../server/render-plan.js';

const seconds = n => Math.round(n * 1000) / 1000;
const sum = (rows, key) => seconds(rows.reduce((n, row) => n + row[key], 0));

function readIncident(text) {
  const files = [];
  let opening, observed;
  for (const [i,line] of text.split(/\r?\n/).entries()) {
    const timestamp = /^\[(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d{3}) ([+-]\d\d:\d\d)\]/.exec(line);
    if (!timestamp) continue;
    const ms = Date.parse(timestamp[1] + 'T' + timestamp[2] + timestamp[3]);
    if (line.endsWith('：FileOpening')) opening = {ms, line:i+1};
    if (opening && line.includes('B站弹幕') && line.endsWith('：已收到首条普通弹幕')) {
      observed = {elapsed:seconds((ms-opening.ms)/1000), line:i+1};
    }
    const close = /：FileClosed；媒体时长 ([\d.]+) 秒；打开至关闭 ([\d.]+) 秒/.exec(line);
    if (!close) continue;
    const duration = Number(close[1]), wall = Number(close[2]);
    // Repeated FileOpening events may instead carry their summary's later flush time.
    const openMs = opening?.ms ?? ms - wall*1000;
    assert.ok(Math.abs((ms-openMs)/1000-wall) < 0.25, 'Unexpected file opening/closing pair');
    const file = {closeLine:i+1, openMs, duration, wall, difference:seconds(wall-duration)};
    if (opening && observed?.elapsed > duration && observed.elapsed < wall) {
      file.probe = {...observed, openingLine:opening.line};
    }
    files.push(file);
    opening = observed = undefined;
  }
  assert.equal(files.length,12,'Expected the December incident with twelve FileClosed records');
  const focus = files.find(f => f.wall===152.2 && f.duration===126.5);
  assert.equal(focus?.probe?.elapsed,146.418,'The delayed first-comment marker is missing');
  assert.ok(files.every(f => f.duration > 2 && f.wall <= 86400 && f.difference >= 0));
  return {files, focus};
}

const point = (at, output=at, reliable=true, input=5000+at) => ({at, output, input, reliable});
function steady(from, to, shift=0) {
  const points = [];
  for(let i=from;i<to;i++) points.push(point(i,i-shift));
  points.push(point(to,to-shift));
  return points;
}

function xmlFor({points, markers}, clocked, wall) {
  const events = markers.map(({at,label}) => ({
    at,
    xml:`<d ${clocked?'cb="1" ':''}p="${at.toFixed(3)},1,25,16777215,0,0,1,0" user="fixture">${label}</d>`,
  }));
  if (clocked) for (const {at, input, output, reliable} of points) events.push({
    at,xml:`<cbclock at="${at.toFixed(6)}" input="${input.toFixed(3)}" output="${output.toFixed(3)}" reliable="${+reliable}"/>`,
  });
  const info = `<BililiveRecorderRecordInfo roomid="1" start_time="${wall}"${clocked?' cbclock="1"':''}/>`;
  return '<i>'+info+events.sort((a,b)=>a.at-b.at).map(e=>e.xml).join('\n')+'</i>';
}

// No pre-populated message rows. A sealed source supplies the media duration that a
// completed FLV index would report. The legacy XML has neither cb nor cbclock.
async function compare(store, ingestor, fixture) {
  const {duration, start=0} = fixture;
  const pair = {};
  for (const clocked of [false,true]) {
    const wall = new Date(start*1000).toISOString();
    const session = store.createSession({room:1,status:'finished',created:new Date(0).toISOString()});
    const source = store.addSource(session.id,path.join(store.root,session.id+'.flv'),start,wall,true);
    store.run('UPDATE sources SET closed=2,duration=? WHERE id=?',duration,source.id);
    store.run('UPDATE sessions SET duration=? WHERE id=?',start+duration,session.id);
    await fs.writeFile(source.xml,xmlFor(fixture,clocked,wall),{flag:'wx'});
    const read = () => ingestor.readDanmaku(store.get('SELECT * FROM sources WHERE id=?',source.id));
    await read();
    await read();
    assert.equal(ingestor.xmlStates.get(source.id)?.complete,true,'XML not fully read');
    const rows = store.all('SELECT id,type,time,text,color FROM danmaku WHERE source=? ORDER BY time,id',source.id);
    const layout = layoutComments(rows);
    const result = {
      rows:Object.fromEntries(rows.map(({text,type,time})=>[text,{type,time:seconds(time-start)}])),
      indexed:rows.length,
      listed:store.messages(session.id,0,start+duration).length,
      layout:layout.map(m=>m.text),
      inMedia:visibleComments(layout,{},start,start+duration).map(m=>m.text),
    };
    assert.equal(Object.keys(result.rows).length,result.indexed,'Duplicated synthetic markers');
    pair[clocked?'clocked':'legacy'] = result;
  }
  return pair;
}

async function replay(store, ingestor, {files,focus}) {
  const tailOnly = [];
  for (const file of files) {
    const {openMs, duration, difference, probe} = file;
    const markers = [{at:duration-1.25,label:'control'}];
    if (difference>0) markers.push({at:probe?.elapsed ?? seconds(duration+difference/2),label:'tail'});
    const pair = await compare(store,ingestor,{
      start:(openMs-files[0].openMs)/1000,duration,markers,points:steady(0,duration),
    });
    for (const result of Object.values(pair)) {
      assert.equal(result.indexed,markers.length);
      assert.equal(result.rows.control.time,seconds(markers[0].at));
      assert.equal(result.rows.control.type,'d');
    }
    assert.deepEqual(pair.clocked.layout,['control']);
    assert.deepEqual(pair.clocked.inMedia,pair.legacy.inMedia);
    if (difference>0) {
      assert.equal(pair.legacy.rows.tail.type,'d');
      assert.equal(pair.clocked.rows.tail.type,'cb-gap');
    }
    tailOnly.push({closeLine:file.closeLine, wall:file.wall, duration, difference,
      tail: difference>0 ? {legacy:pair.legacy.rows.tail, clocked:pair.clocked.rows.tail} : null});
  }

  // The same measured deficit is now placed in the middle. Simulate a jump
  // rewritten to a single 40 ms frame, followed by normal frame cadence.
  const {duration, wall, difference, probe} = focus;
  const cut=60, resume=cut+difference+0.04;
  const middle = await compare(store,ingestor,{
    duration,points:[...steady(0,cut),...steady(resume,wall,difference)],
    markers:[{at:58.5,label:'before'},{at:70,label:'inside'},{at:95.5,label:'after'},{at:probe.elapsed,label:'probe'}],
  });
  assert.equal(middle.legacy.rows.probe.time,probe.elapsed);
  assert.equal(middle.clocked.rows.before.time,58.5);
  assert.equal(middle.clocked.rows.inside.type,'cb-gap');
  assert.equal(middle.clocked.rows.after.time,seconds(95.5-difference));
  const expected = seconds(probe.elapsed-difference);
  assert.deepEqual(middle.clocked.rows.probe,{type:'d',time:expected});
  assert.deepEqual(middle.clocked.layout,['before','after','probe']);
  assert.deepEqual(middle.clocked.inMedia,['before','after','probe']);
  assert.deepEqual(middle.legacy.inMedia,['before','inside','after']);
  assert.equal(middle.clocked.listed,3);

  // Add transport jitter to frame arrivals, without moving ground-truth
  // input PTS or message times. Keep this distinct from actual log evidence.
  const jitterSeconds=0.09;
  const jitterPoints = [...steady(0,cut),...steady(resume,wall,difference)].map(p=>({
    ...p,at:p.at+jitterSeconds*Math.sin(p.at*1.7),
  }));
  const jitterMarkers = Array.from({length:60},(_,i)=>({at:seconds(resume+i+1.25),label:'jitter-'+i}));
  const jitter = await compare(store,ingestor,{duration, points:jitterPoints, markers:jitterMarkers});
  const maxErrors = {};
  for (const [mode,result] of Object.entries(jitter)) {
    assert.equal(result.indexed,jitterMarkers.length);
    maxErrors[mode]=seconds(Math.max(...jitterMarkers.map(({at,label})=>{
      assert.equal(result.rows[label].type,'d');
      return Math.abs(result.rows[label].time - (at-difference));
    })));
  }
  assert.equal(maxErrors.legacy,difference);
  assert.ok(maxErrors.clocked<=jitterSeconds+0.001);
  assert.equal(jitter.clocked.inMedia.length,jitterMarkers.length);

  const catchUp = [];
  for (const delay of [3,10,30,60]) {
    const end = 5+delay;
    const points = steady(0,5);
    for(let i=6;i<=end;i++) points.push(point(end,i,false,5000+i));
    points.push(...steady(end+1,end+4));
    const markers = Array.from({length:delay},(_,i)=>({at:5.25+i,label:'marker-'+i}));
    const pair = await compare(store,ingestor,{duration:end+4,points,markers});
    const maxErrors = {};
    for (const [mode,result] of Object.entries(pair)) {
      assert.equal(result.indexed,markers.length);
      assert.equal(result.inMedia.length,markers.length);
      maxErrors[mode] = Math.max(...markers.map(({label,at})=>Math.abs(result.rows[label].time-at)));
      assert.ok(maxErrors[mode]<0.001);
    }
    catchUp.push({delay,markers:markers.length,maxErrorSeconds:maxErrors});
  }

  const burst = await compare(store,ingestor,{
    duration:4,points:steady(0,4),
    markers:Array.from({length:100},(_,i)=>({at:1+i/1000,label:'burst-'+i})),
  });
  const counts = result=>({indexed:result.indexed,listed:result.listed,layout:result.layout.length});
  assert.deepEqual(counts(burst.legacy),{indexed:50,listed:50,layout:50});
  assert.deepEqual(counts(burst.clocked),{indexed:100,listed:50,layout:50});
  return {
    scope:'本地合成 XML 经过实际索引、SQLite 查询和弹幕布局。两组使用同一工作树的兼容读取与新时钟读取路径。未使用真实弹幕、逐帧录像或外网。',
    observations:{files:files.length,wallSeconds:sum(files,'wall'),mediaSeconds:sum(files,'duration'),
      differenceSeconds:sum(files,'difference'),probe},
    assumptions:[
      '日志只给出时长与连接事件。XML、帧采样和消息为模拟数据，时长差不能直接解释为漏录时长。',
      'A 假设每段正时差都位于尾部。B 仅把重点片段的同一差值移到第 60 秒之后，原始时间戳跳变，保存时被压缩。',
      '抖动对照只在视频收包时间上叠加正负 90 毫秒合成扰动，真实时间和弹幕接收时间不变。',
      '补齐对照假设画面完整回补。突发对照从 XML 开始，不能证明平台发送量或网络接收率。',
    ],
    tailOnly,
    middleGap:{cut,resume:seconds(resume),expected,
      probeErrorSeconds:{legacy:seconds(middle.legacy.rows.probe.time-expected),
        clocked:seconds(middle.clocked.rows.probe.time-expected)},...middle},
    jitter:{amplitudeSeconds:jitterSeconds,markers:jitterMarkers.length,maxErrorSeconds:maxErrors,
      inMedia:{legacy:jitter.legacy.inMedia.length,clocked:jitter.clocked.inMedia.length}},
    catchUp,
    burst:{suppliedInXml:100,displayRate:50,legacy:counts(burst.legacy),clocked:counts(burst.clocked)},
  };
}

assert.equal(process.argv.length,3,'Usage: node replay-danmaku-sync.mjs <daily-log.txt>');
const incident=readIncident(await fs.readFile(process.argv[2],'utf8'));
const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibao-clock-replay-'));
try {
  const store=new Store(root);
  try {
    store.setting(CHAT_RATE_SETTING,50);
    const ingestor=new Ingestor(store);
    try { console.log(JSON.stringify(await replay(store,ingestor,incident),null,2)); }
    finally { ingestor.stop(); }
  } finally { store.close(); }
} finally {
  assert.equal(path.dirname(root),path.resolve(os.tmpdir()));
  assert.ok(path.basename(root).startsWith('caibao-clock-replay-'));
  await fs.rm(root,{recursive:true,force:true});
}
