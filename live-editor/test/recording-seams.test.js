import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../server/store.js';
import {FLV_HEADER,Ingestor} from '../server/ingest.js';
import {prepareDeletion} from '../server/deletion.js';
import {CompactStorage} from '../server/compact-storage.js';
import {BackgroundPreparation} from '../server/background-preparation.js';
import {Media} from '../server/media.js';
import {recordingSeamKey} from '../server/recording-seams.js';
import {flvTag} from './helpers/source-stream-fixture.js';

function input(start,end,change={}) {
  // AVCDecoderConfigurationRecord with SPS/PPS. Only packet framing and
  // identity are exercised here; the installation replay covers decoding.
  const avcc=Buffer.from('0164001fffe1001c6764001facca5014016e9a808080a0000003002000000781e30632c001000468efbcb0','hex');
  const video=flvTag(9,0,avcc.length+5,{header:true}),audio=flvTag(8,0,8,{header:true});
  avcc.copy(video,16);
  if(change.noSps)video[21]=0xe0;
  if(change.config)audio[13]++;
  const packets=[FLV_HEADER,video,audio];
  for(let i=start;i<=end;i++){
    const dts=(i-start)*100,key=i%20===0;
    const v=flvTag(9,dts,20,{key});
    v.writeUInt32BE(v.length-24,16);v[20]=key&&!change.noIdr?0x65:0x41;
    v.writeUInt32BE(i,21);v.writeIntBE(change.compositionMs??20,13,3);
    const a=flvTag(8,dts+4+(change.audioOffset?1:0),8);
    a.writeUInt32BE(i===42&&change.audio?0:i,13);
    packets.push(v,a);
  }
  return Buffer.concat(packets);
}

async function fixture(t,change={},room=12) {
  const dir=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'recorder-seam-test-')));
  const state={store:new Store(dir)};
  t.after(async()=>{state.store.close();await fs.rm(dir,{recursive:true,force:true});});
  const {store}=state,session=store.createSession({room,status:'finished'});
  const originals=path.join(dir,'originals');
  await fs.mkdir(originals,{recursive:true});
  const ingestor=new Ingestor(store);
  const sources=[];
  for(const [name,start,data] of [['old',0,input(0,45,{compositionMs:change.compositionMs})],['new',5,input(40,75,change)]]){
    const file=path.join(originals,name+'.flv');await fs.writeFile(file,data);
    const source=store.addSource(session.id,file,start,new Date(start*1000).toISOString(),true);
    store.run('INSERT INTO source_storage(source,eligible) VALUES(?,1)',source.id);
    sources.push(source);
  }
  await ingestor.tick();
  return {state,store,dir,session,sources,proof:()=>state.store.sources(session.id)[0].seamToNext};
}

test('已封口的相邻来源双轨同一偏移才认作新段关键帧上的重复，磁盘原件保留',async t=>{
  const {proof,sources}=await fixture(t);
  assert.deepEqual(proof(),{next:sources[1].id,videoCut:4,audioCut:4.004,
    nextVideoStart:5,nextAudioStart:5.004,videoPackets:6,audioPackets:6,compositionMs:20});
  assert.deepEqual(await fs.readFile(sources[0].path),input(0,45));
});

test('重复尾部的已保存选段按实际画面来源冻结连麦名牌和摄像头样式',async t=>{
  const {store,session,sources,dir}=await fixture(t);
  const media=new Media(store,{});
  media.work=async()=>{};
  const [old,next]=sources;
  const intervals=[{source:old.id,time:4,end:4.5},{source:next.id,time:5,end:5.5}];
  const labels=intervals.map(interval=>({...interval,participants:[{name:'嘉宾'}]}));
  const cameras=intervals.map(interval=>({...interval,layout:{main:{x:0,y:0,w:.75,h:1},camera:{x:.75,y:0,w:.25,h:1}}}));
  store.linkmic={async ensure(){},events:()=>labels,cameraEvents:()=>cameras};
  store.saveEdit(session.id,{...store.edit(session.id),ranges:[{start:4.1,end:4.4,selected:true}]});
  const options={mode:'clean',exportDirectory:path.join(dir,'exports')};
  try{
    const saved=await media.enqueue(session.id,options);
    const canonical=await media.enqueue(session.id,{...options,ranges:[{start:5.1,end:5.4}]});
    assert.deepEqual(saved.linkmicEvents,[labels[1]]);
    assert.deepEqual(saved.cameraEvents,[cameras[1]]);
    assert.deepEqual(saved.linkmicEvents,canonical.linkmicEvents);
    assert.deepEqual(saved.cameraEvents,canonical.cameraEvents);
    assert.equal(store.edit(session.id).ranges[0].start,4.1);
  }finally{await media.close();}
});

test('已核对接缝在重启后立即可见，反复打开和并发请求不重读文件',async t=>{
  const {state,store,dir,session,sources,proof}=await fixture(t);
  const saved=proof();assert.equal(saved.videoPackets,6);store.close();state.store=new Store(dir);
  t.mock.method(fs,'open',async()=>{throw new Error('不应重读文件');});
  assert.deepEqual(proof(),saved);
  await Promise.all([state.store.indexRecordingSeams(session.id),state.store.indexRecordingSeams(session.id)]);
  assert.equal(fs.open.mock.callCount(),0);
  const originalRows=state.store.sourceRows(session.id);
  assert.ok(originalRows.every(s=>!('seamToNext'in s)));
  const inserted=state.store.addSource(session.id,path.join(dir,'late.flv'),4.6,new Date().toISOString(),true);
  assert.equal(proof(),undefined);
  state.store.run('DELETE FROM sources WHERE id=?',inserted.id);
  state.store.run('UPDATE sources SET pos=pos+1 WHERE id=?',sources[1].id);
  assert.equal(proof(),undefined);
});

test('历史已整理来源从已校验的原片索引恢复接缝，分片可不存在',async t=>{
  const {store,session,sources,proof}=await fixture(t);
  const expected=proof(),storage=new CompactStorage(store,{isBusy:()=>false});
  assert.equal(expected.videoPackets,6);
  for(let n=0;n<sources.length;n++)await storage.tick();
  for(const s of sources){
    assert.equal(store.get('SELECT mode FROM source_storage WHERE source=?',s.id).mode,'direct');
  }
  store.run('DELETE FROM recording_seams');
  await store.indexRecordingSeams(session.id);
  assert.deepEqual(proof(),expected);
});

for(const [name,change,room] of [['音频内容冲突',{audio:true},12],['音视频偏移不一致',{audioOffset:true},12],
  ['两段相同的首个 IDR 显示时间早于解码时间',{compositionMs:-20},12],
  ['编码头改变',{config:true},12],['关键帧标志与真实 IDR 不一致',{noIdr:true},12],['缺少 AVC 解码参数',{noSps:true},12],['其他平台',{},0]]){
  test(name+'时保留两段，再次检查不重复读媒体',async t=>{
    const {store,session,proof}=await fixture(t,change,room);
    assert.equal(proof(),undefined);
    t.mock.method(fs,'open',async()=>{throw new Error('不应重读文件');});
    await store.indexRecordingSeams(session.id);
    assert.equal(fs.open.mock.callCount(),0);
  });
}

test('删除计划快照保持物理来源视图，删除已确认场次同时清除接缝收据',async t=>{
  const {store,session,proof}=await fixture(t);
  assert.equal(proof().videoPackets,6);
  const plan=await prepareDeletion(store,session.id);
  assert.deepEqual(JSON.parse(plan.sourcesSnapshot),JSON.parse(JSON.stringify(store.sourceRows(session.id))));
  await store.deleteSession(session.id,true);
  assert.equal(store.get('SELECT count(*) AS n FROM recording_seams').n,0);
  assert.equal(store.seamSessions.has(session.id),false);
});

test('升级后新核对的接缝只唤醒已有准备目标，保留历史成片及任务，只有同时间线成片满足新目标',async t=>{
  const {store,session:{id},dir}=await fixture(t);
  store.run('DELETE FROM recording_seams');store.seamSessions.clear();
  const other=store.createSession({room:2,status:'finished'});
  let calls=0;
  const media={async prepareNext(){calls++;return {done:true,totalSeconds:8,preparedSeconds:8,bytes:2048};}};
  const scheduler=new BackgroundPreparation(store,media,{idleGraceMs:0});
  const file=path.join(dir,'published-before-upgrade.mp4');
  await fs.writeFile(file,'已保存的历史成片');
  const output={danmakuFile:file},ranges=[{start:0,end:store.session(id).duration}];
  const old={scope:'full',...scheduler.reconciliation.currentSettings(),...store.edit(id),ranges,output};
  const addJob=(key,data)=>store.run("INSERT INTO jobs(id,session,created,status,progress,mode,data,file) VALUES(?,?,?,'done',1,'danmaku',?,?)",
    key,id,new Date().toISOString(),JSON.stringify(data),file);
  try{
    scheduler.enqueue(id);await scheduler.tick();
    assert.equal(scheduler.status(id).status,'ready');
    addJob('old',old);await scheduler.reconciliation.check(id);
    assert.equal(scheduler.status(id).status,'exported');
    await store.indexRecordingSeams(id);
    assert.equal(scheduler.status(id).status,'queued');
    await scheduler.tick();
    assert.equal(scheduler.status(id).status,'ready');assert.equal(calls,2);
    assert.equal(scheduler.status(other.id),null);
    assert.equal(store.get('SELECT data FROM jobs WHERE id=?','old').data,JSON.stringify(old));
    assert.equal(await fs.readFile(file,'utf8'),'已保存的历史成片');
    await store.indexRecordingSeams(id);await scheduler.tick();
    assert.equal(calls,2);
    const recordingKey=recordingSeamKey(store.sources(id));assert.ok(recordingKey);
    addJob('new',{...old,recordingSeamKey:recordingKey});await scheduler.reconciliation.check(id);
    assert.equal(scheduler.status(id).status,'exported');
  }finally{await scheduler.close();}
});
