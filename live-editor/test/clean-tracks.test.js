import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Ingestor,tags,timestamp,retime,FLV_HEADER} from '../server/ingest.js';
import {Store} from '../server/store.js';
import {Media} from '../server/media.js';
import {sourceExportPlan} from '../server/export-plan.js';
import {readTrackScan} from '../server/recording-track-scan.js';
import {RECORDING_STYLE_SETTING} from '../shared/recording-style.js';
import {clipFile} from '../server/output-names.js';

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
const run=(tool,...args)=>execFileSync(tool,['-v','error',...args],{windowsHide:true,maxBuffer:16*1024**2});
const packets=(file,stream)=>JSON.parse(run(ffprobe,'-select_streams',stream,'-show_packets','-show_data_hash','sha256',
  '-show_entries','packet=pts_time,dts_time,data_hash','-of','json',file)).packets;
function sameSound(file,expected){
  const actual=packets(file,'a:0');
  assert.equal(actual.length,expected.length);
  for(const [i,p] of actual.entries()){
    assert.equal(p.data_hash,expected[i].data_hash);
    // FLV timestamps are quantized to milliseconds. MP4 uses 48 kHz.
    for(const k of ['pts_time','dts_time'])assert.ok(Math.abs(p[k]-expected[i][k])<.002);
  }
}
const soundOf=f=>packets(f.file,'a:0').filter(p=>Number(p.pts_time)<f.source.duration);
const frames=file=>run(ffmpeg,'-xerror','-i',file,'-map','0:v:0','-f','framemd5','-').toString().split('\n').filter(s=>s&&!s.startsWith('#')).map(s=>s.split(',').at(-1).trim());
async function fixture(t,{aspect='1',camera=false,other=false,epoch=false,seconds=12,blockSeconds=2}={}){
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-track-'));
  const store=new Store(path.join(root,'data'));store.projectRoot=root;
  const session=store.createSession({status:'finished',room:5050});
  const ingest=new Ingestor(store),file=path.join(root,'recording.flv');
  const media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software',renderBlockSeconds:blockSeconds,
    renderCacheOptions:{minFreeBytes:0,maxBytes:512*1024*1024}});
  media.work=()=>{};
  t.after(async()=>{ingest.stop();media.close();await media.waitForSaves();await media.renderCache.close();
    store.close();await fs.rm(root,{force:true,recursive:true});});
  run(ffmpeg,'-f','lavfi','-i','testsrc2=size=320x180:rate=30','-itsoffset','0.12','-f','lavfi','-i','sine=sample_rate=48000',
    '-vf','setsar='+aspect,'-t',String(seconds),'-c:v','libx264','-threads','2','-preset',other?'ultrafast':'veryfast',
    '-crf','20','-g','30','-bf','0','-sc_threshold','0','-pix_fmt','yuv420p','-c:a','aac','-y',file);
  if(epoch){
    const different=path.join(root,'different.flv');
    run(ffmpeg,'-i',file,'-c','copy','-bsf:v','h264_metadata=level=4.1','-y',different);
    const read=async name=>tags((await fs.readFile(name)).subarray(13)).items.map(t=>t.tag);
    const header=all=>all.find(b=>b[0]===9&&b[12]===0);
    const normal=await read(file),alt=header(await read(different)),parts=[FLV_HEADER];
    for(const tag of normal){
      if(tag[0]===9&&tag[12]===1&&[4000,6000].includes(timestamp(tag)))
        parts.push(retime(timestamp(tag)===4000?alt:header(normal),timestamp(tag)));
      parts.push(tag);
    }
    await fs.writeFile(file,Buffer.concat(parts));
  }
  const source=store.addSource(session.id,file,0,session.created,true);
  await fs.writeFile(source.xml,'<i><d p="3,1,25,16777215,0,0,0,0">TEST</d></i>');
  for(let i=0;i<4;i++)await ingest.tick();
  if(camera){
    const events=[{source:source.id,time:4.1,end:5.7,layout:{main:{x:0,y:44/180,w:.5,h:.5},camera:{x:.75,y:44/180,w:.25,h:1/3}}}];
    store.linkmic={ensure:async()=>{},events:()=>[],cameraEvents:()=>structuredClone(events)};
    store.setting(RECORDING_STYLE_SETTING,{cameraPosition:'top-right',cameraSize:24});
  }
  const prepare=async()=>{
    for(let i=0;i<16;i++)if((await media.prepareNext(session.id)).done)return;
    assert.fail('preparation did not finish');
  };
  const create=mode=>media.enqueue(session.id,{scope:'full',mode,exportDirectory:path.join(root,'out')});
  const exportNow=async mode=>{
    const job=await create(mode),file=await media.exportJob(job);
    return {job,file,overlay:clipFile(file,'danmaku')};
  };
  return {store,session,source:store.sources(session.id)[0],media,file,create,prepare,exportNow};
}

test('sealed unspecified aspect with matching AVC copies original picture and AAC for prepared dual and clean exports',async t=>{
  const f=await fixture(t,{aspect:'0'});
  const scan=readTrackScan(f.store,f.source);
  assert.equal(scan.video,360);assert.ok(scan.audio>500);assert.ok(scan.continuous);
  assert.ok(scan.keys>=10);assert.equal(scan.changes,0);
  const metadata=await f.media.probeSource(f.source);
  assert.equal(metadata.sampleAspectRatio,null);
  const expected=packets(f.file,'v:0'),sound=soundOf(f);
  await f.prepare();
  for(const mode of ['dual','clean']){
    const {file,overlay,job}=await f.exportNow(mode);
    assert.equal(job.cleanStreamCopy,true,JSON.stringify(job.performance));
    assert.equal(job.audioStreamCopy,true);
    assert.deepEqual(packets(file,'v:0'),expected);
    sameSound(file,sound);
    if(mode==='dual'){
      assert.ok(job.performance.cacheRatio>.99);sameSound(overlay,sound);
      assert.equal(job.performance.stages.clean,undefined);
    }
  }
  const job={scope:'full',ranges:[{start:0,end:f.source.duration}]};
  for(const encodingSignature of [null,metadata.encodingSignature.replace('SHA256:','SHA256:0')]){
    const plan=await sourceExportPlan(f.media,job,[f.source],{...metadata,encodingSignature});
    assert.equal(plan.canCopyOriginal,false);assert.ok(plan.canCopyAudio);
  }
});

test('explicit non-square pixels rebuild clean video without discarding a good audio track or overlay',async t=>{
  const f=await fixture(t,{aspect:'4/3'});await f.prepare();
  const {job,file,overlay}=await f.exportNow('dual');
  assert.equal(job.cleanStreamCopy,false);assert.match(job.performance.cleanReason,/像素宽高比/);
  assert.equal(job.audioStreamCopy,true,JSON.stringify(job.performance));assert.ok(job.performance.cacheRatio>.99);
  assert.equal(job.performance.stages.clean.count,1);
  for(const p of [file,overlay])sameSound(p,soundOf(f));
});

for(const other of [false,true])test('camera GOP repair verifies decoded joins and keeps the prepared overlay, different profile='+other,async t=>{
  const f=await fixture(t,{camera:true,other});
  await f.prepare();
  const {job,file,overlay}=await f.exportNow('dual');
  const p=job.performance;
  assert.equal(job.preparationFallback,undefined);assert.ok(p.cacheRatio>.99);
  if(other){
    assert.equal(p.cleanWindowMiss,true);assert.equal(p.clean,'重编码');
  }else{
    assert.equal(p.clean,'局部重编码',JSON.stringify(p));
    assert.equal(p.cleanRenderedSeconds,2);assert.equal(p.cleanReusedSeconds,10);
    const raw=packets(f.file,'v:0'),after=packets(file,'v:0');
    assert.equal(after.length,360);
    for(const [i,packet] of after.entries()){
      if(i<120||i>=180)assert.equal(packet.data_hash,raw[i].data_hash,'packet '+i);
      assert.ok(Math.abs(packet.pts_time-i/30)<.0011&&Math.abs(packet.dts_time-i/30)<.0011);
    }
  }
  assert.equal(frames(file).length,360);assert.equal(frames(overlay).length>=360,true);
  assert.notEqual(frames(file)[145],frames(f.file)[145]);
  sameSound(file,soundOf(f));
});

test('an isolated AVC configuration change is repaired at IDRs without rewriting its neighbors',async t=>{
  const f=await fixture(t,{epoch:true});
  const scan=readTrackScan(f.store,f.source);
  assert.equal(scan.changes,2);assert.equal(scan.examples[0].track,'video');
  const plan=await sourceExportPlan(f.media,{scope:'full',mode:'clean',ranges:[{start:0,end:f.source.duration}]},[f.source]);
  assert.equal(plan.canCopyStreams,false);assert.equal(plan.canCopyAudio,true);
  assert.equal(plan.cleanWindows?.redraw,2);
  const test=await f.exportNow('clean'),p=test.job.performance;
  assert.equal(p.clean,'局部重编码',JSON.stringify(p));
  assert.equal(p.cleanRenderedSeconds,2);assert.equal(test.job.audioStreamCopy,true);
  const src=packets(f.file,'v:0'),out=packets(test.file,'v:0');
  assert.equal(out.length,src.length);
  for(let i=0;i<src.length;i++)if(i<120||i>=180)assert.equal(out[i].data_hash,src[i].data_hash);
  assert.equal(frames(test.file).length,src.length);
  sameSound(test.file,soundOf(f));
});

test('no speculative splicing while the recorder is writing, paused writer does not lose overlay cache',async t=>{
  const f=await fixture(t,{camera:true});
  await f.prepare();f.media.isRecording=()=>true;
  const result=await f.exportNow('dual');
  assert.equal(result.job.performance.clean,'重编码');assert.equal(result.job.performance.cleanWindowMiss,undefined);
  assert.equal(result.job.performance.route,'prepared-v9');assert.equal(result.job.performance.stages.clean.count,1);
});

for(const code of ['ENOSPC','MEDIA_STALLED','SOURCE_CHANGED','EXPORT_CANCELLED']){
  test('clean window repair never consumes a hard error '+code,async t=>{
    const f=await fixture(t,{camera:true});
    const render=f.media.renderer.renderVideo.bind(f.media.renderer);
    f.media.renderer.renderVideo=async(plan,...args)=>{
      if(plan.cleanVideo)throw Object.assign(Error(code),{code});
      return render(plan,...args);
    };
    const job=await f.create('clean');
    await assert.rejects(f.media.exportJob(job),{code});
    assert.equal(job.publishedFiles,undefined);
    assert.equal(f.media.children.size,0);
  });
}

// A short version of the 3690/3810-second incident, cheap enough for every
// platform build. Time varies by host. Assert actual work instead of wall time.
for(const aspect of ['0','4/3'])test('97% overlay coverage reports and executes the correct clean route, SAR='+aspect,async t=>{
  const f=await fixture(t,{seconds:31,aspect,blockSeconds:10});
  const id=f.session.id;
  for(let i=0;i<6;i++)if((await f.media.prepareNext(id,{ranges:[{start:0,end:30}]})).done)break;
  const forecast=await f.media.exportForecast(id);
  assert.equal(forecast.candidate,30);
  assert.equal(forecast.video,aspect==='0'?'copy':'encode');
  const {job,file,overlay}=await f.exportNow('dual');
  const p=job.performance;
  assert.equal(Math.round(100*p.cacheRatio),97);
  assert.equal(p.reusedVideoSeconds,30);assert.equal(p.stages.render.count,1);
  assert.equal(p.stages.clean?.count??0,aspect==='0'?0:1);
  assert.equal(p.clean,aspect==='0'?'直接封装':'重编码');
  assert.equal(job.audioStreamCopy,true);
  assert.ok(!p.blockFallback&&!job.autoPost);
  for(const output of [file,overlay]){
    sameSound(output,soundOf(f));
    run(ffmpeg,'-xerror','-i',output,'-f','null','-');
  }
});

test('a one-minute camera change cannot force three minutes of clean rendering',async t=>{
  const f=await fixture(t,{camera:true,seconds:180});
  const events=f.store.linkmic.cameraEvents();
  f.store.linkmic.cameraEvents=()=>[{...events[0],time:60.1,end:119.8}];
  const result=await f.exportNow('clean');
  const p=result.job.performance;
  assert.equal(p.clean,'局部重编码',JSON.stringify(p));
  assert.equal(p.cleanRenderedSeconds,60);
  assert.ok(p.cleanReusedSeconds>=119);
  assert.equal(p.stages.clean.count,3,'one compatibility sample and two bounded renders');
  const original=packets(f.file,'v:0'),output=packets(result.file,'v:0');
  assert.equal(output.length,original.length);
  for(const [i,frame] of output.entries()){
    if(i<1800||i>=3600)assert.equal(frame.data_hash,original[i].data_hash);
    assert.ok(Math.abs(frame.pts_time-i/30)<.0011);
  }
  run(ffmpeg,'-xerror','-i',result.file,'-f','null','-');
});
test('opted-in full export backfills verified missing blocks once and leaves older exports intact',async t=>{
  const f=await fixture(t,{aspect:'0',seconds:31,blockSeconds:10}),id=f.session.id;
  for(let i=0;i<6;i++)if((await f.media.prepareNext(id,{ranges:[{start:0,end:30}]})).done)break;
  f.media.preparation={enabled:true,row:()=>({scope:'full',generation:1}),wake(){},yieldForForeground(){}};
  const a=await f.exportNow('dual'),before=await fs.readFile(a.overlay);
  assert.equal(a.job.performance.reusedVideoSeconds,30);
  const realTail=Math.round((Math.round(f.source.duration*60)-1800)*1000/60)/1000;
  assert.ok(realTail>0);
  assert.equal(a.job.performance.cacheAudit.promoted,realTail,JSON.stringify(a.job.performance));
  const b=await f.exportNow('dual');
  assert.equal(b.job.performance.cacheRatio,1);
  assert.equal(b.job.performance.stages.render,undefined);
  assert.deepEqual(await fs.readFile(a.overlay),before);
  sameSound(b.overlay,soundOf(f));
});

test('legacy audit decodes exactly the expected output frames and yields during a recording',async t=>{
  const {validateLegacyVideo}=await import('../server/cache-integrity.js');
  const f=await fixture(t,{aspect:'0',seconds:5,blockSeconds:5});
  await f.prepare();
  const file=[...f.media.renderCache.entries.values()][0].file;
  const plan=await f.media.renderer.describe(f.session.id,f.store.edit(f.session.id));
  const frames=Math.round(plan.profile.fps*f.source.duration);
  assert.equal(await validateLegacyVideo(f.media.renderer,plan,file,frames),true);
  assert.equal(await validateLegacyVideo(f.media.renderer,plan,file,frames+1),false);
  f.media.isRecording=()=>true;
  assert.equal(await validateLegacyVideo(f.media.renderer,plan,file,frames),false);
});

test('optional full-session cache backfill gives way to a writer or low disk without delaying publication',async t=>{
  const f=await fixture(t,{aspect:'0',seconds:8,blockSeconds:4});
  f.media.preparation={enabled:true,row:()=>({scope:'full',generation:1}),wake(){},yieldForForeground(){}};
  f.media.isRecording=()=>true;
  const during=await f.exportNow('dual');
  assert.equal(f.media.renderCache.entries.size,0);
  assert.equal(during.job.preparationFallback,undefined);
  const old=await fs.readFile(during.overlay);
  f.media.isRecording=()=>false;
  // Use a real prepared route on software encoders as well as hardware.
  await f.media.prepareNext(f.session.id,{ranges:[{start:0,end:4}]});
  assert.equal(f.media.renderCache.entries.size,1);
  f.media.renderCache.statfs=async()=>({bavail:0n,bsize:4096n});
  const low=await f.exportNow('dual');
  assert.equal(low.job.preparationFallback,undefined);
  assert.ok(low.job.performance.cacheAudit.skipped>0);
  assert.equal(f.media.renderCache.entries.size,1);
  assert.equal(low.job.performance.reusedVideoSeconds,4);
  assert.deepEqual(await fs.readFile(during.overlay),old);
  for(const file of [low.file,low.overlay]){
    sameSound(file,soundOf(f));
    run(ffmpeg,'-xerror','-i',file,'-f','null','-');
  }
});

test('one real low-rate verifier can decode a block while another writer stays healthy',async t=>{
  const {validateLegacyVideo}=await import('../server/cache-integrity.js');
  const {VerificationBudget}=await import('../server/cache-verification.js');
  const f=await fixture(t,{aspect:'0',seconds:5,blockSeconds:5});
  await f.prepare();
  const file=[...f.media.renderCache.entries.values()][0].file;
  const plan=await f.media.renderer.describe(f.session.id,f.store.edit(f.session.id));
  f.media.isRecording=()=>true;
  f.media.cacheWriterHealth=()=>({state:'healthy'});
  f.media.livePreparationResources=async()=>({supported:false});
  const budget=new VerificationBudget(f.media);
  await budget.admit();assert.equal(budget.rate.threads,1);
  assert.equal(await validateLegacyVideo(f.media.renderer,plan,file,
    Math.round(plan.profile.fps*f.source.duration),undefined,false,budget),true);
  assert.equal(f.media.children.size,0);
});
