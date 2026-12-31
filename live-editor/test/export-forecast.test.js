import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createApp,fetch} from './helpers/authenticated-app.js';
import {historicalInterval,speedClass} from '../server/export-forecast.js';
import {startTrackScan,observeHeader,observePacket} from '../server/recording-track-scan.js';
import {ui} from '../shared/ui-copy.js';

const info={metadataVersion:2,codec:'h264',pixelFormat:'yuv420p',sampleAspectRatio:'4:3',
  width:1280,height:720,fps:30,videoStreams:1,audioStreams:1,audioCodec:'aac',bFrames:0};

test('only comparable full exports can supply an estimate',()=>{
  const cohort={key:'key',coverage:.97,seconds:3600,video:'encode',audio:'copy'};
  const sample=(patch={})=>({scope:'full',timing:Object.assign([240000,.98,0,null,null,'encode','copy',null,3600,'key'],patch)});
  assert.deepEqual(historicalInterval([sample(),sample()],cohort),{low:204,high:288,samples:2});
  for(const bad of [sample({0:0}),sample({0:900000}),sample({1:.73}),sample({5:'copy'}),sample({6:'encode'}),
    sample({8:10}),sample({9:'old'}),{...sample(),scope:'clips'},{}])
    assert.equal(historicalInterval([bad,sample()],cohort),undefined);
});

test('recording scan is bounded, retains no tag bytes and never clears an observed AAC gap',()=>{
  const scan=startTrackScan(),header=Buffer.alloc(20);
  header[0]=8;header.writeUInt16BE(0x1190,13);observeHeader(scan,header,false,0);
  const packet=Buffer.alloc(20);packet[0]=8;packet[11]=0xaf;packet[12]=1;
  for(let i=0;i<10000;i++)observePacket(scan,packet,Math.round(i*1024000/48000));
  assert.equal(scan.continuous,true);
  observePacket(scan,packet,220000);
  for(let i=0;i<50;i++)observeHeader(scan,header,true,i*30);
  assert.equal(scan.continuous,false);assert.equal(scan.examples.length,8);assert.equal(scan.changes,50);
  assert.ok(JSON.stringify(scan).length<512);
});

test('forecast uses only bounded candidate ranges and compact history, never probes active recording or exposes messages',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-forecast-'));
  const app=await createApp({data:root,port:0,noRecorder:true,ffmpeg:'unused',ffprobe:'unused',preparation:false,compact:false,updatesAutoCheck:false});
  t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});});
  const {store,media}=app,session=store.createSession({status:'finished',room:5050});
  const source=store.addSource(session.id,path.join(root,'private.flv'),0,session.created,true);
  store.run('UPDATE sources SET closed=2,duration=3600 WHERE id=?',source.id);
  store.run('UPDATE sessions SET duration=3600 WHERE id=?',session.id);
  store.run('INSERT INTO keyframes VALUES(?,?,?,?)',source.id,0,0,0);
  const url=app.runtime.origin+'/api/sessions/'+session.id+'/export-forecast';
  const query=async()=>{const response=await fetch(url);assert.equal(response.status,200);return response.json();};
  media.probeSource=()=>assert.fail('no media work during estimate');
  const first=await query();assert.ok(first.pending);
  store.setting('metadata:'+source.id,info);
  const values=[0,0,300000,1800000].map((start,i)=>[String(i),{spec:{sessionId:session.id,
    sourceId:source.id,startMs:start,endMs:i===3?3500000:1800000}}]);
  const cache=media.renderCache;
  media.renderCache={entries:new Map(values)};
  try{
    const key=speedClass(info,'dual',media.exportAcceleration,60);
    for(const id of ['a','b']){
      store.run("INSERT INTO jobs(id,session,status,mode,file,data) VALUES(?,?,'done','dual','clean.mp4',?)",
        id,session.id,JSON.stringify({id,scope:'full',comments:[{text:'private message'}],performance:{cacheRatio:.97,
          elapsedMs:900000,durationSeconds:3600,speedClass:key,clean:'重编码',audio:'直接复用'}}));
    }
    const plan=await query();
    assert.equal(plan.video,'encode');assert.equal(plan.audio,'copy');assert.equal(plan.candidate,3500);
    assert.match(plan.videoReason,/像素/);
    assert.doesNotMatch(JSON.stringify(plan),/private|\.flv|1280/);
    assert.equal(plan.estimates.dual.samples,2);assert.equal(plan.estimates.clean,undefined);
    store.setting('export-scan:'+source.id,{version:1,pos:13,continuous:false});
    assert.equal((await query()).audio,'check');
    media.isRecording=()=>true;
    assert.equal((await query()).pending,true);
    assert.equal((await fetch(app.runtime.origin+'/api/sessions/missing/export-forecast')).status,404);
  }finally{media.renderCache=cache;}
});

test('a high overlay hit rate does not mask clean encoding in the completed job',()=>{
  const text=ui.workbench.本次导出详情({elapsedMs:1104740,video:'encode',audio:'encode',cacheRatio:.96844});
  assert.match(ui.workbench.本次导出详情({elapsedMs:2000,video:'encode',cleanCause:'需要调整像素宽高比'}),/纯净版重新编码（需要调整像素宽高比）/);
  assert.match(text,/97%/);assert.match(text,/18 分 25 秒/);assert.match(text,/纯净版重新编码/);assert.match(text,/音频重新处理/);
  assert.match(ui.workbench.本次导出详情({elapsedMs:2000,video:'partial',cleanSeconds:4.2}),/局部重画 4\.2 秒/);
});
