import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { Ingestor } from '../server/ingest.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setImmediate as turn } from 'node:timers/promises';
import { Store } from '../server/store.js';
import { Media } from '../server/media.js';
import { MediaScheduler } from '../server/media-scheduler.js';
import { LiveRecordingHealth } from '../server/live-recording-health.js';
import { VerificationBudget } from '../server/cache-verification.js';
import { transportFixture, flvTag } from './helpers/source-stream-fixture.js';

async function workspace(t) {
  // TestContext.after runs in registration order. Unwind dependencies in
  // reverse so Windows never has to unlink an open SQLite database.
  const cleanup=new AsyncDisposableStack();
  t.after(()=>cleanup.disposeAsync());
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-media-check-'));
  cleanup.defer(()=>fs.rm(root,{recursive:true,force:true}));
  return {root,cleanup};
}

function openMedia(cleanup,store,ingest,options) {
  cleanup.defer(()=>store.close());
  cleanup.defer(()=>ingest.stop());
  const media=new Media(store,options);
  cleanup.defer(async()=>{media.close();await media.waitForSaves();});
  return media;
}

test('scheduler checks automatic admission only for waiting tasks, including after cancellation',async()=>{
  let reads=0,checks=0,allowed=false;
  const scheduler=new MediaScheduler({
    recording:()=>{reads++;return true;},
    automaticAllowed:()=>{checks++;return allowed;}
  });
  try {
    const trace=[];
    await scheduler.run('interactive',null,()=>trace.push('preview'));
    assert.equal(checks,0);
    const controller=new AbortController();
    const waiting=scheduler.run('automatic',controller.signal,()=>assert.fail('cancelled task started'));
    assert.equal(checks,1);
    const cancelled=assert.rejects(waiting,{name:'AbortError'});
    controller.abort();await cancelled;
    assert.equal(checks,1);
    assert.equal(reads,2);
    assert.equal(scheduler.timer,null);
    const job=scheduler.run('automatic',null,()=>trace.push('upload'));
    await scheduler.run('foreground',null,()=>trace.push('export'));
    allowed=true;scheduler.drain();await job;
    assert.deepEqual(trace,['preview','export','upload']);
  } finally {scheduler.close();}
});

test('multiple recording rooms preserve old source errors, writer stalls, aliases and changed bindings',async t=>{
  const {root,cleanup}=await workspace(t);
  const store=new Store(root);
  cleanup.defer(()=>store.close());
  // Writer health is gated by a separate CPU budget, including on small CI runners.
  let cores=4;
  t.mock.method(os,'availableParallelism',()=>cores);
  let now=10000;
  const rooms=[];
  const lag=new Set();
  for(let i=0;i<8;i++){
    const id='s'+i,platform=['bilibili','douyin','xiaohongshu'][i%3];
    store.createSession({id,status:'recording',room:i%3===0?100+i:0});
    const webRid=String(200+i);
    if(i%3)store.setting(platform+'-session:'+id,{platform,webRid});
    for(let k=0;k<4;k++)store.run('INSERT INTO sources(id,session,start,duration,closed) VALUES(?,?,?,?,?)',
      id+'-'+k,id,k*180,180,k===3?0:2);
    rooms.unshift({platform,roomId:800+i,shortId:100+i,webRid,recording:true,recordingStats:{totalOutputBytes:0,sessionMaxTimestamp:0},
      recordingProgress:{bytes:0,mediaMs:0,writeLatencyMs:1}});
  }
  const health=new LiveRecordingHealth({store,recorder:{rooms},platform:'darwin',now:()=>now,
    ingestor:{healthSnapshot:id=>({observedAt:now,unreadBytes:0,writeLatencyMs:lag.has(id)?600:1})},
    loopMonitor:()=>({max:1,enable(){},disable(){},reset(){}})});
  cleanup.defer(()=>health.close());
  const calls=t.mock.method(store,'writerSources');
  const poll=()=>{
    now+=500;health.automaticMemory={at:now,bytes:3*1024**3};
    for(const room of rooms){
      room.recordingObservedAt=room.recordingProgress.observedAt=now;
      room.recordingStats.totalOutputBytes++;room.recordingStats.sessionMaxTimestamp+=500;
      room.recordingProgress.bytes++;room.recordingProgress.mediaMs+=500;
    }
    return health.publicationState();
  };
  assert.equal(poll().state,'observing');assert.equal(poll().state,'healthy');
  assert.equal(calls.mock.callCount(),2);
  cores=3;
  assert.deepEqual(poll(),{state:'observing',reason:'录制期间保守上传'});
  const evidence=health.writerState();
  assert.equal(evidence.state,'limited');
  assert.equal(health.automaticWorkHealthy(health.publicationState(evidence)),false);
  const budget=new VerificationBudget({isRecording:()=>true,cacheWriterHealth:()=>health.writerState()});
  await budget.admit();
  assert.equal(budget.rate.threads,1);assert.equal(budget.rate.readRate,6);
  lag.add('s4-3');
  assert.equal(health.publicationState().state,'pressure');
  assert.throws(()=>budget.check(),{code:'CACHE_VERIFY_DEFERRED'});
  lag.clear();
  cores=4;
  assert.equal(poll().state,'healthy');
  lag.add('s4-3');assert.equal(poll().state,'pressure');lag.clear();
  store.run("UPDATE sources SET error='disk error' WHERE id='s5-1'");
  assert.equal(poll().state,'paused');
  store.run("UPDATE sources SET error='' WHERE id='s5-1'");
  store.setting('douyin-session:s1',{platform:'douyin',webRid:'new-id'});
  assert.equal(poll().state,'observing');
  store.setting('douyin-session:s1',{platform:'douyin',webRid:'201'});
  assert.equal(poll().state,'healthy');
  store.run("UPDATE sources SET closed=0 WHERE id='s6-2'");
  assert.equal(poll().state,'observing');
});

test('live metadata reuse is limited to identical bytes, source, seek and tool, without persistent metadata',async t=>{
  const {root,cleanup}=await workspace(t);
  const {source,store,ingest,file}=await transportFixture(root,{start:0,seconds:9,live:true,videoBytes:128});
  const media=openMedia(cleanup,store,ingest);
  const options={background:true,fresh:true,live:true};
  let calls=0;
  media.probe=async f=>{assert.ok((await fs.stat(f)).size>0);return {codec:'h264',width:++calls};};
  const sample=()=>media.probeSource(source,0,options);
  const initial=await sample();initial.width=-1;
  assert.equal((await sample()).width,1);
  await fs.appendFile(file,Buffer.concat([flvTag(9,9000,64,{key:true}),flvTag(9,10000,64,{key:true})]));
  await ingest.tick();
  assert.equal((await sample()).width,1);
  await media.probeSource(source,2,options);assert.equal(calls,2);
  await sample();assert.equal(calls,3);
  media.ffprobe='different-probe';await sample();assert.equal(calls,4);
  await media.probeSource(source,0,{fresh:true,background:true});assert.equal(calls,5);
  assert.equal(store.setting('metadata:'+source.id),undefined);
  const abort=new AbortController();abort.abort();
  await assert.rejects(media.probeSource(source,0,{...options,signal:abort.signal}),{name:'AbortError'});
  assert.equal(media.probes.size,0);
  const chunk=store.get('SELECT path FROM chunks WHERE source=? AND seq=0',source.id);
  await fs.unlink(chunk.path);
  await assert.rejects(sample());
  assert.equal(calls,5);
});

test('an idle Mac shares the encoder probe and drains it on source failure', {skip:process.platform!=='darwin',timeout:10000}, async t=>{
  const {root,cleanup}=await workspace(t);
  const {source,store,ingest,session}=await transportFixture(root,{start:0,seconds:8,videoBytes:64});
  const media=openMedia(cleanup,store,ingest,{exportAcceleration:'auto'});
  const started=Promise.withResolvers(),ready=Promise.withResolvers();
  let calls=0;
  media.probeSource=async()=>ready.promise;
  media.processInternal=async(_args,{signal})=>{
    calls++;started.resolve();
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  };
  const job={id:'failed',session:session.id,scope:'clips',mode:'dual',ranges:[{start:source.start,end:source.start+2}],outputRoot:store.root};
  const result=assert.rejects(media.performExportJob(job),/probe failure/);
  await started.promise;
  ready.reject(new Error('probe failure'));
  await result;
  assert.equal(media.scheduler.active.size,0);
  assert.equal(media.encoderProbe,null);
  assert.equal(media.exportEncoder,null);
  assert.equal(calls,1);
  for(const gate of ['recording','preview','copy','recovery','automatic']){
    media.isRecording=()=>gate==='recording';
    if(gate==='preview')media.previews.set('ui',{});
    const input={...job,mode:gate==='copy'?'clean':'dual',processingRecovery:gate==='recovery'?{}:undefined,autoPost:gate==='automatic'?{}:undefined};
    await assert.rejects(media.performExportJob(input),/probe failure/);
    media.previews.clear();await turn();assert.equal(calls,1);
  }
});

test('a fractional clip keeps every frame and audio packet when skipping subtitle preroll',async t=>{
  const {root,cleanup}=await workspace(t);
  const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
  const file=path.join(root,'test.flv');
  execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=30000/1001',
    '-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','4','-c:v','libx264','-threads','2',
    '-bf','2','-g','90','-pix_fmt','yuv420p','-c:a','aac','-f','flv',file]);
  const store=new Store(path.join(root,'data'));store.projectRoot=root;
  const ingest=new Ingestor(store);
  const media=openMedia(cleanup,store,ingest,{ffmpeg,ffprobe,exportAcceleration:'software'});
  media.work=async()=>{};
  const session=store.createSession({status:'finished',room:123});
  const source=store.addSource(session.id,file,0,session.created,true);
  const messages=Array.from({length:76},(_,i)=>'<d p="'+(i/20)+',1,25,16777215,0,0,42,0">test '+i+'</d>');
  await fs.writeFile(source.xml,'<i>'+messages.join('')+'</i>');
  for(let i=0;i<5;i++)await ingest.tick();
  const render=media.processExportVideo.bind(media);
  const cut=async(reference,from,to)=>{
    let visits=0;
    media.processExportVideo=(args,opts)=>{
      const actual=args.map(v=>{
        if(typeof v!=='string'||!v.includes('ass='))return v;
        return v.replace(/(fps=(?:30|60)),trim=start=[0-9.]+,ass=/g,(filter,fps)=>{
          visits++;return reference?fps+',ass=':filter;
        });
      });
      return render(actual,opts);
    };
    const job=await media.enqueue(session.id,{scope:'clips',mode:'dual',ranges:[{start:from,end:to}],
      exportDirectory:path.join(root,reference?'reference':'local')});
    await media.exportJob(job);
    assert.equal(visits,1);
    return [job.output.file,job.output.danmakuFile].map(part=>{
      const frames=execFileSync(ffmpeg,['-v','error','-xerror','-i',part,'-map','0:v:0','-map','0:a:0',
        '-fps_mode','passthrough','-c:v','rawvideo','-c:a','pcm_s16le','-f','streamhash','-hash','sha256','-'],{encoding:'utf8'});
      const clock=execFileSync(ffprobe,['-v','error','-show_packets','-show_entries','packet=stream_index,pts,dts,duration',
        '-of','csv',part],{encoding:'utf8'});
      assert.ok(clock.includes('packet,0,')&&clock.includes('packet,1,'));
      return {frames,clock};
    });
  };
  const ref=await cut(true,2.419,3.318);
  assert.deepEqual(await cut(false,2.419,3.318),ref);
});
