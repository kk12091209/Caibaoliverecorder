import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import os,{constants} from 'node:os';
import {existsSync} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {Store} from '../server/store.js';
import {FLV_HEADER,Ingestor} from '../server/ingest.js';
import {recordingAnchor} from '../server/recording-content.js';
import {indexWriteStages,liveIndexSyncPath,syncLiveIndex} from '../server/live-index-sync.js';
import {sampleLiveWait} from '../server/live-preparation-report.js';
import {flvTag} from './helpers/source-stream-fixture.js';

async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'index-order-'));
  const store=new Store(root);
  t.after(async()=>{store.ingestor?.stop();store.close();await fs.rm(root,{recursive:true,force:true});});
  await fs.mkdir(path.join(root,'originals'));
  const file=path.join(root,'originals','recording.flv');
  const tags=Array.from({length:6},(_,i)=>flvTag(9,i*1000,512,{key:true}));
  await fs.writeFile(file,Buffer.concat([FLV_HEADER,...tags]));
  const stat=await fs.stat(file,{bigint:true});
  const session=store.createSession({status:'recording'});
  const source=store.addSource(session.id,file);
  store.run('INSERT INTO source_storage(source,eligible) VALUES(?,1)',source.id);
  store.run('INSERT INTO source_file_receipts(source,path,anchor) VALUES(?,?,?)',source.id,file,recordingAnchor(stat));
  const calls=[],stages=[],state={pos:13+tags[0].length,end:1};
  const input={store,source,state,stat,original:{fd:31},out:{fd:41,sync:async()=>calls.push('full')},stage:s=>stages.push(s)};
  const system={device:String(stat.dev),fence:async(a,b,end)=>{assert.deepEqual([a,b,end],[31,41,state.pos]);calls.push('ordered');return 0;}};
  const sync=(now=0)=>syncLiveIndex(input,system,now);
  return {store,source,state,stat,tags,input,calls,system,sync,stages};
}

test('only owned active staging uses ordering and a full checkpoint caps each group by wall, media or bytes',async t=>{
  const {state,calls,sync}=await fixture(t);
  for(const [now,seconds,bytes,full] of [
    [0,1,0,true],[1000,2,10,false],[9999,3,10,false],[10000,4,10,true],
    [11000,14,10,true],[11001,14.1,8*1024*1024,true],[11200,15,1,false],[9000,16,10,true]
  ]){
    state.end=seconds;state.pos+=bytes;
    await sync(now);
    assert.deepEqual(calls.splice(0),full?['ordered','full']:['ordered']);
  }
});

test('closed, imported, missing, replaced, multi-linked, unsafe and other-volume sources retain full sync',async t=>{
  const {state,store,source,input,system,calls,sync}=await fixture(t);
  const onlyFull=async(run=sync)=>{await run();assert.deepEqual(calls.splice(0),['full']);assert.equal(state.syncGroup,undefined);};
  await onlyFull(()=>syncLiveIndex(input,null));
  const device=system.device;
  system.device='other';await onlyFull();system.device=device;
  const db=store.cleanupDatabase;
  store.cleanupDatabase=['other'];await onlyFull();store.cleanupDatabase=db;
  const {stat,original}=input;
  input.original=null;await onlyFull();input.original=original;
  input.stat={...stat,nlink:2n};await onlyFull();
  input.stat={...stat,isFile:()=>true,ino:stat.ino+1n};await onlyFull();input.stat=stat;
  source.closed=1;await onlyFull();source.closed=0;
  for(const statement of [
    "UPDATE sessions SET status='waiting'","UPDATE sessions SET deleted_at='removed'",
    "UPDATE sources SET closed=1","UPDATE sources SET error='io'","UPDATE source_storage SET eligible=0",
    "UPDATE source_storage SET status='done'","UPDATE source_file_receipts SET fingerprint='sealed'",
    'DELETE FROM source_file_receipts'
  ]){
    store.db.exec('SAVEPOINT sample');store.db.exec(statement);await onlyFull();
    store.db.exec('ROLLBACK TO sample; RELEASE sample');
  }
  await sync();assert.deepEqual(calls,['ordered','full']);
});

test('unsupported barriers fall back once per source, real sync errors and failed full checkpoints do not publish',async t=>{
  const {state,system,sync,input,calls}=await fixture(t);
  const good=system.fence;
  let tries=0;
  system.fence=async()=>{tries++;return 1;};
  await sync();await sync(1000);assert.equal(tries,1);assert.deepEqual(calls.splice(0),['full','full']);
  delete state.fullSyncOnly;
  for(const code of ['ENOSPC','EDQUOT','EIO','EBADF']){
    if(!constants.errno[code])continue;
    system.fence=async()=>-constants.errno[code];
    await assert.rejects(sync(),{code});assert.equal(state.syncGroup,undefined);
  }
  assert.deepEqual(calls,[]);
  system.fence=good;input.out.sync=async()=>{throw Object.assign(Error(),{code:'ENOSPC'});};
  await assert.rejects(sync(),{code:'ENOSPC'});assert.equal(state.syncGroup,undefined);
});

test('bounded, phase-only diagnostics keep total latency and never echo arbitrary input',()=>{
  let at=1;
  const health={},stage=indexWriteStages(health,()=>at);
  stage('write');at+=4;stage('full');at+=780;stage('rename');at+=2;stage(null);
  assert.equal(health.slowestStage,'full');assert.equal(health.slowestStageMs,780);assert.equal(health.writeStage,null);
  const report={at:0};
  for(const phase of ['write','full','barrier','secret-path']){
    sampleLiveWait(report,{incident:{index:786,stage:phase,stageMs:780}},at++);
  }
  sampleLiveWait(report,{},at++,{longestWrite:11862,peakQueued:4312345});
  sampleLiveWait(report,{},at++,{longestWrite:600,peakQueued:42});
  sampleLiveWait(report,{},at++,{longestWrite:Infinity,peakQueued:'secret'});
  assert.equal(report.longestWrite,11862);
  assert.equal(report.peakQueued,4312345);
  assert.equal(report.incidents.length,3);
  assert.match(report.incidents[0],/索引786ms.*分片完整同步 780ms/);
  assert.match(report.incidents[1],/原片与分片顺序同步/);
  assert.doesNotMatch(report.incidents.join(' '),/secret/);
});

const nativeTest=process.platform==='darwin'&&existsSync(liveIndexSyncPath())?test:test.skip;
nativeTest('macOS real APFS fence uses open handles only and never treats aliases as ordered',async t=>{
  const {source,store}=await fixture(t);
  const native=createRequire(import.meta.url)(liveIndexSyncPath());
  const raw=await fs.open(source.path,'r'),out=await fs.open(path.join(store.root,'copy'),'wx');
  const other=await fs.open(source.path,'r');
  try{
    await out.writeFile(Buffer.alloc(100));
    assert.throws(()=>native.fence(raw.fd,raw.fd,100),TypeError);
    assert.equal(await native.fence(raw.fd,other.fd,200),1);
    assert.equal(await native.fence(raw.fd,out.fd,999999),1);
    assert.equal(await native.fence(raw.fd,out.fd,200),0);
  }finally{await Promise.all([raw.close(),out.close(),other.close()]);}
});

nativeTest('stalled then failed second ordered write cannot move the cursor or lose the original, retry resumes exactly',async t=>{
  const {store,source,tags}=await fixture(t);
  const native=createRequire(import.meta.url)(liveIndexSyncPath()),real=native.fence;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let n=0,now=10000;
  t.mock.method(native,'fence',async(...args)=>{
    if(++n!==2)return real(...args);
    entered.resolve();await release.promise;return -constants.errno.ENOSPC;
  });
  const ingestor=new Ingestor(store,{now:()=>now});
  const progress=()=>store.get('SELECT pos,(SELECT count(*) FROM chunks) AS n FROM sources WHERE id=?',source.id);
  const pending=ingestor.tick();
  await Promise.race([entered.promise,pending.then(()=>assert.fail('ordering was not used'))]);
  const check=()=>assert.deepEqual({...progress()},{pos:13+tags[0].length,n:1});
  try{check();assert.equal(ingestor.healthSnapshot(source.id).writeStage,'barrier');}
  finally{release.resolve();await pending;}
  check();
  now+=31000;
  await ingestor.tick();
  assert.equal(progress().n,tags.length-1);
  store.run('UPDATE sources SET closed=1 WHERE id=?',source.id);
  await ingestor.tick();
  const parts=store.all('SELECT path FROM chunks ORDER BY seq');
  assert.equal(parts.length,tags.length);
  for(const [i,p] of parts.entries())assert.deepEqual(await fs.readFile(p.path),tags[i]);
  assert.deepEqual(await fs.readFile(source.path),Buffer.concat([FLV_HEADER,...tags]));
});

nativeTest('kill after ordered rename, before SQLite commit, then index exactly from the durable prefix',async t=>{
  const {store,source,tags}=await fixture(t);
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import fs from 'node:fs/promises';
    import {createRequire} from 'node:module';
    import {Store} from ${JSON.stringify(new URL('../server/store.js',import.meta.url).href)};
    import {Ingestor} from ${JSON.stringify(new URL('../server/ingest.js',import.meta.url).href)};
    const native=createRequire(import.meta.url)(${JSON.stringify(liveIndexSyncPath())});
    const real=native.fence,rename=fs.rename;
    let ordered=0;
    native.fence=async(...args)=>{
      const code=await real(...args);
      if(code===0)ordered++;
      return code;
    };
    fs.rename=async(from,to)=>{
      await rename(from,to);
      if(ordered===3&&to.endsWith('00000002.flvpart'))process.kill(process.pid,'SIGKILL');
    };
    const store=new Store(process.argv[1]);
    await new Ingestor(store).tick();
    store.close();
  `,store.root],{encoding:'utf8',timeout:10000});
  assert.equal(child.signal,'SIGKILL',child.stderr);
  const progress=()=>store.get('SELECT pos,(SELECT count(*) FROM chunks) AS n FROM sources WHERE id=?',source.id);
  assert.deepEqual({...progress()},{n:2,pos:13+tags[0].length+tags[1].length});
  assert.equal(store.get('PRAGMA integrity_check').integrity_check,'ok');
  const ingest=new Ingestor(store);
  store.run('UPDATE sources SET closed=1 WHERE id=?',source.id);
  await ingest.tick();
  const pieces=store.all('SELECT seq,path FROM chunks ORDER BY seq');
  assert.equal(pieces.length,tags.length);
  for(const [i,p] of pieces.entries()){
    assert.equal(p.seq,i);
    assert.deepEqual(await fs.readFile(p.path),tags[i]);
  }
  assert.equal(progress().pos,(await fs.stat(source.path)).size);
  assert.deepEqual(await fs.readFile(source.path),Buffer.concat([FLV_HEADER,...tags]));
});

test('successful DB timings distinguish begin, work and commit without logging queries',async t=>{
  const {store}=await fixture(t);
  const stamps=[];
  const clock=t.mock.method(performance,'now',()=>stamps.shift()??0);
  try{
    for(const [step,marks] of [['begin',[1,321,322,323]],['work',[1,2,322,323]],['commit',[1,2,3,323]]]){
      stamps.push(...marks);
      store.transaction(()=>store.get('SELECT 42 AS private_marker'));
      const event=store.lastTransactionWait;
      assert.equal(event.step,step);assert.equal(event.ms,320);
      assert.deepEqual(Object.keys(event).sort(),['at','ms','step']);
    }
    const last=store.lastTransactionWait;
    assert.throws(()=>store.transaction(()=>{throw new Error('rollback');}),/rollback/);
    assert.equal(store.lastTransactionWait,last);
  }finally{clock.mock.restore();}
});
