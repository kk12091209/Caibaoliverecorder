import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../server/store.js';
import {Media} from '../server/media.js';
import {Ingestor} from '../server/ingest.js';
import {workbenchLibrary} from '../server/workbench-snapshot.js';
import {restoreLinkmicEvents} from '../server/export-linkmic-snapshot.js';

test('export history projects the required fields, recovers old rows and tracks writes from another connection', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'caibo-job-summary-'));
  let store = new Store(root);
  t.after(async () => {store.close();await fs.rm(root,{recursive:true,force:true});});
  const session = store.createSession({status:'finished'});
  const details = {scope:'full',clipIndex:1,clipCount:3,autoPost:{enabled:true},
    output:{danmakuFile:'danmaku.mp4'},processingRecovery:{completedSteps:5},
    pendingPublication:{directory:'stage'},outputRoot:'exports',canRetrySave:true,
    automaticRetries:2,resumedExportSteps:3, linkmicEvents:[{participants:[{name:'人物'.repeat(400_000)}]}]};
  store.run("INSERT INTO jobs(id,session,status,mode,file,data) VALUES('legacy',?,'interrupted','dual','clean.mp4',?)",session.id,JSON.stringify(details));
  store.run("DELETE FROM export_job_summaries WHERE job='legacy'"); // Row from an earlier schema.
  assert.equal(store.get("SELECT job FROM export_job_summaries WHERE job='legacy'"),undefined);
  store.close();
  store = new Store(root);
  assert.ok(store.get("SELECT length(details) AS bytes FROM export_job_summaries WHERE job='legacy'").bytes<512);
  const read = workbenchLibrary(store,{bilibili:{rooms:[]},materialOrigins:rows=>rows});
  const originalDetails = store.jobDetails.bind(store);
  store.jobDetails = () => assert.fail('the list must not materialize job payloads');
  const initial = read().jobs[0];
  assert.deepEqual({scope:initial.scope,clipIndex:initial.clipIndex,clipCount:initial.clipCount,autoPostExport:initial.autoPostExport,
    danmaku:initial.danmaku_file,retained:initial.hasRetainedFiles,recovery:initial.hasProcessingRecovery,savedSteps:initial.savedExportSteps,
    retries:initial.automaticRetries,resumed:initial.resumedExportSteps,root:initial.exportDirectory,retrySave:initial.canRetrySave,retryExport:initial.canRetryExport},
  {scope:'full',clipIndex:1,clipCount:3,autoPostExport:true,danmaku:'danmaku.mp4',retained:true,recovery:true,savedSteps:5,
    retries:2,resumed:3,root:'exports',retrySave:true,retryExport:true});
  assert.ok(store.get("SELECT length(details) AS bytes FROM export_job_summaries WHERE job='legacy'").bytes<512);
  assert.deepEqual(read().jobs[0],initial);
  const second = new DatabaseSync(path.join(root,'editor.sqlite'));
  try {
    second.prepare("UPDATE jobs SET data=?,status='done' WHERE id='legacy'").run(JSON.stringify({output:{danmakuFile:'new.mp4'},automaticRetries:3}));
  } finally {second.close();}
  const refreshed = read().jobs[0];
  assert.equal(refreshed.danmaku_file,'new.mp4');
  assert.equal(refreshed.scope,'clips');
  assert.equal(refreshed.canRetrySave,false);
  assert.equal(refreshed.canRetryExport,false);
  assert.equal(refreshed.hasRetainedFiles,false);
  assert.equal(refreshed.automaticRetries,3);
  store.run("UPDATE jobs SET data=? WHERE id='legacy'",JSON.stringify({scope:'full',cleanStreamCopy:true,
    performance:{elapsedMs:4567,cacheRatio:.75,stages:{render:{name:'not shown'}}},gifts:[{user:'not shown'}]}));
  const timed=read().jobs[0];
  assert.deepEqual(timed.timing,{elapsedMs:4567,cacheRatio:.75,cleanCopy:true});
  assert.doesNotMatch(JSON.stringify(timed),/not shown/);
  store.run("UPDATE jobs SET data=? WHERE id='legacy'",JSON.stringify({scope:'full',cleanStreamCopy:true,renderedVideoSeconds:8,
    performance:{elapsedMs:9123,cacheRatio:7192/7200,patchCount:1,patchSeconds:8}}));
  const {cacheRatio,...summary}=read().jobs[0].timing;
  // SQLite JSON projections round real values to decimal before JavaScript reads them.
  assert.ok(Math.abs(cacheRatio-7192/7200)<1e-12);
  assert.deepEqual(summary,{elapsedMs:9123,cleanCopy:true,renderedSeconds:8});
  store.run("UPDATE jobs SET data=? WHERE id='legacy'",JSON.stringify({scope:'full',cleanStreamCopy:true,
    performance:{elapsedMs:300000,cacheRatio:0,assistedSeconds:960,assistedBlocks:16}}));
  assert.deepEqual(read().jobs[0].timing,{elapsedMs:300000,cleanCopy:true,cacheRatio:0,assistedSeconds:960});
  for(const [cacheMiss,cacheRatio,expected] of [['layout',0,'layout'],['profile',.75,undefined],
      ['a private title',0,undefined],['toString',0,undefined]]){
    store.run("UPDATE jobs SET data=? WHERE id='legacy'",JSON.stringify({scope:'full',
      performance:{elapsedMs:2500,cacheRatio,cacheMiss}}));
    assert.equal(read().jobs[0].timing.cacheMiss,expected);
  }
  store.jobDetails = originalDetails;
  store.run("UPDATE jobs SET data=? WHERE id='legacy'",JSON.stringify({id:'other'}));
  const invalid = read().jobs[0];
  assert.equal(invalid.status,'failed');
  assert.equal(invalid.canRetryExport,false);
  assert.equal(store.get("SELECT count(*) AS n FROM recovery_records WHERE record_key='legacy'").n,1);
  store.run("DELETE FROM jobs WHERE id='legacy'");
  assert.equal(store.get("SELECT job FROM export_job_summaries WHERE job='legacy'"),undefined);
});

test('turnover budget preserves different frame counts for a dual clip starting 10 ms before a roster change', async t => {
  const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-avatar-turnover-'));
  const input=path.join(root,'source.flv'),store=new Store(path.join(root,'data'));
  const media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});
  media.work=async()=>{};
  t.after(async()=>{media.close();await media.waitForSaves();store.close();await fs.rm(root,{recursive:true,force:true});});
  const run=args=>execFileSync(ffmpeg,['-v','error',...args]);
  run(['-f','lavfi','-i','color=black:s=160x160:r=15','-f','lavfi','-i','sine=sample_rate=48000','-t','2',
    '-c:v','libx264','-g','15','-bf','0','-c:a','aac','-f','flv',input]);
  const png=run(['-f','lavfi','-i','color=red:s=24x24','-frames:v','1','-threads','1','-f','image2pipe','-c:v','png','pipe:1']);
  const session=store.createSession({status:'finished'}),source=store.addSource(session.id,input,0,undefined,true);
  const ingest=new Ingestor(store);
  for(let i=0;i<4;i++)await ingest.tick();
  const people=Array.from({length:60},(_,index)=>{
    const avatar=index.toString(16).padStart(64,'0');
    store.run('INSERT INTO linkmic_avatars(source,hash,png) VALUES(?,?,?)',source.id,avatar,png);
    return {position:index%30,owner:index%30===0,name:'Guest '+index,linkId:'guest-'+index,avatar};
  });
  const layout={source:source.id,mode:'radio',layout:'douyin-radio',scene:9,layoutId:76,seatCount:29};
  store.linkmic={async ensure(){},events(){return [
    {...layout,time:0,end:.5,participants:people.slice(0,30)},
    {...layout,time:.5,end:2,participants:people.slice(30)}
  ];}};
  const job=await media.enqueue(session.id,{mode:'dual',ranges:[{start:.49,end:1.8}],exportDirectory:path.join(root,'exports')});
  const clean=await media.exportJob(job);
  assert.deepEqual(Object.values(job.overlaySplitParts).flat(),['0@0.5']);
  const count=file=>Number(execFileSync(ffprobe,['-v','error','-select_streams','v:0','-show_entries','stream=nb_frames','-of','csv=p=0',file],{encoding:'utf8'}));
  assert.equal(count(clean),20);
  assert.equal(count(job.output.danmakuFile),79);
  const first=run(['-i',job.output.danmakuFile,'-frames:v','1','-vf','scale=180:320','-pix_fmt','rgb24','-f','rawvideo','pipe:1']);
  let red=0;
  for(let index=0;index<first.length;index+=3)
    if(first[index]>175&&first[index+1]<60&&first[index+2]<60)red++;
  assert.ok(red>100,'the first danmaku frame retains the avatar layer');
});

test('a compact clip snapshot is restored after restart and renders the same decoded video as its legacy job', async t => {
  const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg', ffprobe=process.env.FFPROBE_PATH||'ffprobe';
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'caibo-frozen-clip-'));
  const input = path.join(root,'isolated.flv'), data = path.join(root,'data'), output = path.join(root,'exports');
  let store = new Store(data), media;
  store.projectRoot=root;
  t.after(async () => {media?.close();await media?.waitForSaves();store.close();await fs.rm(root,{recursive:true,force:true});});
  execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color=black:size=320x180:rate=30','-t','4','-c:v','libx264','-g','30','-bf','0','-f','flv',input]);
  const session = store.createSession({status:'finished'}), source = store.addSource(session.id,input,0,undefined,true);
  const ingest = new Ingestor(store);
  for (let i=0;i<4;i++) await ingest.tick();
  media = new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});
  media.work = async () => {};

  const host = {id:'1',x:0,y:0,w:.5,h:1,owner:true,name:'FROZEN HOST NAME'};
  const guest = {id:'2',x:.5,y:0,w:.5,h:1,name:'FROZEN GUEST NAME'};
  const frames = Array.from({length:12},(_,i) => ({source:source.id,time:i/4,end:(i+1)/4,
    participants:[host,i<6?guest:{...guest,name:'SWITCHED FROZEN GUEST'}]}));
  const reads = [];
  store.linkmic = {async ensure(){},events(id,from,to){reads.push([id,from,to]);return frames.filter(frame=>frame.end>from&&frame.time<to);}};
  const ranges = [{start:1,end:2.5}];
  const enqueued = await media.enqueue(session.id,{mode:'clean',ranges,exportDirectory:output});
  assert.deepEqual(reads,[[session.id,1,2.5]]);
  const row = store.get('SELECT * FROM jobs WHERE id=?',enqueued.id), frozen = JSON.parse(row.data);
  assert.equal(Object.hasOwn(frozen,'linkmicEvents'),false);
  assert.equal(frozen.linkmicTimeline.people.length,3);
  const originalEvents = JSON.stringify(enqueued.linkmicEvents);
  restoreLinkmicEvents(frozen);
  assert.equal(JSON.stringify(frozen.linkmicEvents),originalEvents,'checkpoint hash input survives packing');
  assert.equal(JSON.stringify(frozen),row.data,'restored events remain compact in subsequent writes');
  const legacy = {...frozen,linkmicEvents:structuredClone(frozen.linkmicEvents)};
  delete legacy.linkmicTimeline;
  const legacyOutput = await media.reserveOutput(legacy,store.session(session.id),store.sources(session.id));
  legacy.id='legacy';
  legacy.output=legacyOutput;
  store.saveEdit(session.id,{...store.edit(session.id),ranges:[{start:0,end:.5}]});
  media.suspendForExit();
  store.close();

  store = new Store(data);
  store.projectRoot=root;
  store.linkmic = {async ensure(){assert.fail('an existing export has its own layout');},events(){assert.fail('do not re-read the live layout');}};
  media = new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});
  await media.recoverInterruptedExports();
  await media.work();
  await media.waitForSaves();
  const completed = store.get('SELECT * FROM jobs WHERE id=?',enqueued.id), persisted = JSON.parse(completed.data);
  assert.equal(completed.status,'done',completed.error);
  assert.deepEqual(persisted.linkmicTimeline,JSON.parse(row.data).linkmicTimeline);
  assert.deepEqual(persisted.ranges,ranges);
  const oldOutput = await media.exportJob(legacy);
  const framesAt = file => execFileSync(ffmpeg,['-v','error','-xerror','-i',file,'-map','0:v','-f','framemd5','pipe:1'],{encoding:'utf8'});
  assert.equal(framesAt(completed.file),framesAt(oldOutput));
});

test('弹幕导出在确认后和预留目录期间核对剪辑版本，冲突时整批回退',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-confirm-edit-'));
  const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
  const store=new Store(path.join(root,'data'));
  const media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});
  media.work=async()=>{};
  t.after(async()=>{media.close();await media.waitForSaves();store.close();await fs.rm(root,{recursive:true,force:true});});
  const input=path.join(root,'video.flv');
  execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color=black:s=160x160:r=15','-t','4','-c:v','libx264','-g','15','-bf','0','-f','flv',input]);
  const {id}=store.createSession({status:'finished'});
  store.addSource(id,input,0,undefined,true);
  const ingest=new Ingestor(store);
  for(let i=0;i<5;i++)await ingest.tick();
  const ranges=[{start:0,end:1},{start:2,end:3}];
  const clip={ranges,mode:'dual',exportDirectory:path.join(root,'exports'),expectedRevision:0};
  store.saveEdit(id,{revision:0,ranges,excluded:['hide']});
  await assert.rejects(media.enqueue(id,clip),{status:409});
  await assert.rejects(media.enqueue(id,{...clip,expectedRevision:'1'}),/剪辑版本/);
  await assert.rejects(media.enqueue(id,{...clip,scope:'full',mode:'danmaku'}),{status:409});
  const reserve=media.reserveOutput.bind(media),dirs=[];
  media.reserveOutput=async(...args)=>{
    const output=await reserve(...args);
    dirs.push(output.reservation||output.dir);
    if(dirs.length===2)store.saveEdit(id,{revision:1,ranges,excluded:['new']});
    return output;
  };
  await assert.rejects(media.enqueue(id,{...clip,expectedRevision:1}),{status:409});
  assert.equal(store.get('SELECT COUNT(*) AS n FROM jobs').n,0);
  assert.equal(dirs.length,2);
  for(const dir of dirs)await assert.rejects(fs.stat(dir),{code:'ENOENT'});
  media.reserveOutput=reserve;
  const {jobs}=await media.enqueue(id,{...clip,expectedRevision:2});
  store.saveEdit(id,{revision:2,ranges,excluded:[]});
  assert.equal(jobs.length,2);
  for(const job of jobs){
    const snapshot=JSON.parse(store.get('SELECT data FROM jobs WHERE id=?',job.id).data);
    assert.equal(snapshot.revision,2);
    assert.deepEqual(snapshot.excluded,['new']);
  }
  const clean=await media.enqueue(id,{...clip,mode:'clean'});
  assert.equal(clean.jobs.length,2);
});
