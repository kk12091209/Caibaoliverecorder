import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {AutoPost} from '../server/auto-post.js';
import {Ingestor} from '../server/ingest.js';
import {Media} from '../server/media.js';
import {Store} from '../server/store.js';
import {softwareEncoder} from '../server/export-encoding.js';
import {renderForegroundParts} from '../server/render-foreground.js';
import {saveRetryFixture} from './helpers/save-retry-fixture.js';

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg', ffprobe=process.env.FFPROBE_PATH||'ffprobe';
const command=(tool,args)=>execFileSync(tool,['-v','error',...args],{encoding:'utf8',windowsHide:true});
const oldMessage='缓存视频编码参数不同，将使用常规导出。';

for (const persistent of [false,true]) test(
  'legacy blocked dual export recovers on the original ID with real AVC, audio and one post: '+(persistent?'regular fallback':'local repair'),
  {timeout:90000},async t=>{
    const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-compat-')));
    const key='douyin:10001', recorder={anchors:[{key}],recordingForAnchor:()=>null};
    const credentials={get:()=> 'DedeUserID=123',snapshot:()=>({platforms:{bilibili:{configured:true}}})};
    const submissions=[],renders=[];
    const publisher={
      snapshot:()=>({configured:true,accountUid:'123'}),assertCategory:async()=>{},
      async submit(input){ input.beforeSend();submissions.push(input);return {taskId:'local-only'}; },
      async task(id){assert.equal(id,'local-only');return {status:'submitted',bvid:'BVfixture'};}
    };
    let store,media,post;
    const open=old=>{
      store=new Store(path.join(root,'data'));
      store.defaultExportRoot=path.join(root,'exports');
      media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});
      media.work=async()=>{};
      post=new AutoPost(store,credentials,media,recorder,()=>false,publisher);
      const renderer=media.renderer, render=renderer.renderVideo.bind(renderer);
      media.renderCache.hasReady=async()=>true;
      renderer.foregroundParts=async(_plan,[segment])=>[0,2,4].map((from,i)=>({
        source:segment.source,from,to:i===2?segment.to:from+2
      }));
      renderer.sequenceAllowed=()=>false;
      renderer.renderVideo=async(plan,source,from,to,file,options)=>{
        renders.push(from);
        // Change only the SPS level, retaining valid media and checkpoint identities.
        if (from===2&&(old||persistent)) plan={...plan,profile:{...plan.profile,
          arguments:[...plan.profile.arguments,'-level:v','4.1']}};
        return render(plan,source,from,to,file,options);
      };
      if(old){
        // Emulate the previous pre-mux stop. No modern error flag or route hint
        // is added to the serialized job, only the legacy checkpoint and text.
        media.performExportJob=job=>renderer.exportJob(job,softwareEncoder());
        const inspect=renderer.inspect.bind(renderer);
        let first;
        renderer.inspect=async file=>{
          const info=await inspect(file);
          first??=info.encodingSignature;
          if(first!==info.encodingSignature)throw Object.assign(new Error(oldMessage),{code:'PREP_INCOMPATIBLE'});
          return info;
        };
        // The CPU reorder path can read the freshly rendered metadata directly.
        const foreground=renderer.renderForegroundParts.bind(renderer);
        renderer.renderForegroundParts=(plan,...args)=>foreground({...plan,profile:{...plan.profile,reorderFrames:0}},...args);
      }
    };
    const close=async()=>{await post.close();media.close();await media.waitForSaves();store.close();};
    open(true);
    t.after(async()=>{await close();await fs.rm(root,{recursive:true,force:true});});
    await post.settings(key,{enabled:true,titleTemplate:'回放',description:'',homepage:'',tags:['直播'],
      categoryId:'171',mode:'dual',copyright:1,accountUid:'123'});
    const session=store.createSession({room:123,status:'finished',created:new Date(Date.now()+1000).toISOString()});
    const file=path.join(root,'capture.flv');
    command(ffmpeg,['-f','lavfi','-i','testsrc2=size=320x180:rate=30','-f','lavfi','-i','sine=frequency=440:sample_rate=48000',
      '-t','7','-c:v','libx264','-g','30','-bf','0','-pix_fmt','yuv420p','-c:a','aac','-y',file]);
    const src=store.addSource(session.id,file,0,session.created,true);
    await fs.writeFile(src.xml,'<i><d p="2.3,1,25,16777215,0,0,0,0">TEST</d></i>');
    const ingest=new Ingestor(store);
    for(let i=0;i<4;i++)await ingest.tick();
    ingest.stop();
    post.capture(session,key);await post.tick();
    const id=post.snapshot().jobs[0].exportJob;
    const row=()=>store.get('SELECT * FROM jobs WHERE id=?',id);
    const details=()=>JSON.parse(row().data);
    assert.ok(id);await Media.prototype.work.call(media);await post.tick();
    assert.equal(row().error,oldMessage);
    assert.equal(row().status,'failed');
    const before=details();
    assert.equal(before.processingRecovery.completedSteps,3);
    assert.equal(post.snapshot().jobs[0].status,'blocked');
    assert.equal(submissions.length,0);
    await close();open(false);
    renders.length=0;
    await post.tick();
    const retries=await Promise.allSettled([media.retryExport(id),media.retryExport(id)]);
    assert.equal(retries.filter(r=>r.status==='fulfilled').length,1);
    await post.tick();assert.equal(submissions.length,0);
    await Media.prototype.work.call(media);
    assert.equal(row().status,'done',row().error);
    const saved=details();
    assert.equal(saved.output.file,before.output.file);
    assert.equal(saved.autoPost,session.id);
    assert.equal(saved.resumedExportSteps,3);
    assert.equal(saved.performance.route,persistent?'regular-v1':'prepared-v9');
    assert.deepEqual(renders,[2]);
    assert.equal(saved.performance.foregroundBlocks,3);
    const conflicts=saved.performance.conflicts;
    assert.equal(conflicts.count,1);assert.equal(conflicts.seconds,2);
    assert.deepEqual(conflicts.samples,[{block:2,from:2,to:4,origin:'导出',fields:['级别','编码头']}]);
    if(persistent){
      const fallback=saved.performance.blockFallback;
      assert.equal(fallback.phase,'弹幕分片修复');
      assert.equal(fallback.renders,1);
      assert.ok(fallback.elapsedMs>0&&fallback.elapsedMs<saved.performance.elapsedMs);
    }else assert.equal(saved.performance.blockFallback,undefined);
    if(!persistent)assert.equal(saved.performance.compatibilityRepairs,1);
    else assert.equal(saved.requireRegularExport,true);
    assert.equal(saved.publishedFiles.length,2);
    for(const {path:video} of saved.publishedFiles){
      const streams=JSON.parse(command(ffprobe,['-show_streams','-of','json',video])).streams;
      assert.deepEqual(streams.map(s=>s.codec_type).sort(),['audio','video']);
      assert.ok(streams.every(s=>Math.abs(Number(s.duration)-7)<.2));
      command(ffmpeg,['-xerror','-i',video,'-f','null','-']);
    }
    await Promise.all([post.tick(),post.tick(),post.tick()]);
    assert.equal(post.snapshot().jobs[0].status,'uploading',post.snapshot().jobs[0].error);
    await close();open(false);
    await post.tick();await post.tick();
    assert.equal(post.snapshot().jobs[0].status,'submitted');
    assert.equal(post.snapshot().jobs[0].exportJob,id);
    assert.equal(store.get('SELECT COUNT(*) n FROM jobs').n,1);
    assert.equal(submissions.length,1);
    assert.deepEqual(submissions[0].parts.map(p=>p.title),['弹幕版','纯净版']);
    await assert.rejects(media.retryExport(id));
  });

test('mixed prepared leases and 42 AMD checkpoints rebuild only the outlier in private storage',async()=>{
  const src={id:'session'},cache='/shared/first.mp4',dir=path.resolve('private');
  const parts=[{source:src,from:0,to:30,file:cache,cached:true},
    ...Array.from({length:42},(_,i)=>({source:src,from:30+60*i,to:90+60*i}))];
  const calls=[];
  const pipeline={media:{},encodedInfo:new Map(),
    inspect:async file=>({encodingSignature:file===cache?'A':'B'}),
    renderVideo:async(_plan,_source,from,to,file)=>calls.push([from,to,file])};
  let hits=0;
  const checkpoint={run:async(_key,work,[name])=>{if(name.includes('-block-'))return work();hits++;}};
  const plan={automatic:true,profile:{encoder:{id:'h264_amf',hardware:true,maxSessions:1},fps:30}};
  const output=await renderForegroundParts(pipeline,plan,parts,dir,{checkpoint});
  assert.equal(hits,42);assert.deepEqual(calls,[[0,30,path.join(dir,'part-0-block-0.mp4')]]);
  assert.equal(parts[0].file,cache);assert.equal(output.files.length,43);
  assert.equal(output.files.some(p=>p.file===cache),false);
});

for(const code of ['ENOSPC','MEDIA_STALLED','SOURCE_CHANGED','EXPORT_CANCELLED','PREP_INCOMPATIBLE'])test(
  'prepared failure keeps storage, cancellation and save barriers: '+code,async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-compat-fault-'));
    const store=new Store(path.join(root,'data'));
    const f=await saveRetryFixture(store);
    t.after(async()=>{f.media.close();await f.media.waitForSaves();store.close();await fs.rm(root,{recursive:true,force:true});});
    f.media.renderCache.hasReady=async()=>true;
    f.media.renderer.exportJob=async()=>{throw Object.assign(Error(code),{code,savePending:code==='PREP_INCOMPATIBLE'});};
    let attempts=0;f.media.encodeJob=async()=>{attempts++;};
    await assert.rejects(f.media.exportJob(f.job),{code});
    assert.equal(attempts,0);
  });

for(const hardware of [true,false]) test('one incompatible '+(hardware?'hardware':'CPU')+' plan stays on regular export after restart',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-compat-resume-'));
  const store=new Store(path.join(root,'data'));
  const f=await saveRetryFixture(store,undefined,{scope:'full',mode:'danmaku'});
  t.after(async()=>{f.media.close();await f.media.waitForSaves();store.close();await fs.rm(root,{recursive:true,force:true});});
  store.run('UPDATE sessions SET duration=120 WHERE id=?',f.session.id);
  store.run('UPDATE sources SET duration=120 WHERE id=?',f.source.id);
  if(hardware)f.media.selectExportEncoder=async()=>({hardware:true,id:'h264_amf',args:['-quality','balanced'],maxSessions:1});
  f.media.renderCache.hasReady=async()=>false;
  let plans=0,regular=0;
  f.media.renderer.exportJob=async(_job,_encoder,_source,options)=>{
    plans++;assert.equal(!!options.cpuCheckpoints,!hardware);
    throw Object.assign(new Error('mixed signatures'),{code:'PREP_INCOMPATIBLE'});
  };
  const encode=f.media.encodeJob.bind(f.media);
  f.media.encodeJob=async(...args)=>{
    if(!regular++)throw Object.assign(Error('disk busy'),{code:'MEDIA_STALLED'});
    return encode(...args);
  };
  const row=()=>store.get('SELECT status,error,data FROM jobs WHERE id=?',f.job.id);
  await f.run();
  assert.equal(row().error,'disk busy');
  assert.equal(JSON.parse(row().data).requireRegularExport,true);
  await f.media.retryExport(f.job.id);
  await f.run();
  assert.equal(row().status,'done',row().error);
  assert.equal(JSON.parse(row().data).encoderFallback,undefined);
  assert.equal(plans,1);assert.equal(regular,2);
});
