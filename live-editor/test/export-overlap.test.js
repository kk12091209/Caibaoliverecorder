import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../server/store.js';
import {Ingestor} from '../server/ingest.js';
import {Media} from '../server/media.js';
import {canOverlap,runSpareCopy} from '../server/export-overlap.js';
import {DEFAULT_DANMAKU_STYLE,DANMAKU_STYLE_SETTING} from '../shared/danmaku-style.js';

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
const exec=(tool,...args)=>execFileSync(tool,['-v','error',...args],{windowsHide:true,maxBuffer:8*1024**2});
const resources=async()=>({cores:8,total:16*1024**3,available:7*1024**3});
const sample=()=>({idlePolicy:{resources},exportContext:{getStore:()=>({stages:{}})}});
const packets=file=>exec(ffprobe,'-show_packets','-show_data_hash','sha256','-show_entries',
  'packet=stream_index,pts_time,dts_time,duration_time,data_hash','-of','compact',file).toString().split('\n');

test('only a fresh, full, unprepared dual job on an idle machine can overlap copies',async()=>{
  const m=sample(),job={mode:'dual'},parts=Array.from({length:6},()=>({}));
  const plan={fullExport:true,profile:{encoder:{hardware:true}},sourceExport:{duration:301,entries:[{}],canCopyOriginal:true}};
  const check=()=>canOverlap(m,job,plan,parts);
  assert.equal(await check(),true);
  for(const changes of [{closed:true},{isRecording:()=>true},{previews:new Map([['active',{}]])},
    {interactiveChildren:new Set([{}])},{scheduler:{queue:[{kind:'interactive'}]}},
    {idlePolicy:{resources:async()=>({cores:4,total:16*1024**3,available:2*1024**3})}},
    {idlePolicy:{resources:async()=>{throw Error('unavailable');}}}]){
    assert.equal(await canOverlap({...m,...changes},job,plan,parts),false);
  }
  assert.equal(await canOverlap(m,{...job,processingRecovery:{}},plan,parts),false);
  assert.equal(await canOverlap(m,{mode:'clean'},plan,parts),false);
  assert.equal(await canOverlap(m,job,{...plan,cpuCheckpoints:true},parts),false);
  assert.equal(await canOverlap(m,job,plan,[...parts,{repairSpec:{}}]),false);
  assert.equal(await canOverlap(m,job,plan,[...parts,{cached:true}]),false);
  plan.profile.encoder.maxSessions=1;
  assert.equal(await check(),false);
});

test('a spare stream-copy yields to new recording pressure and can never run an encoder',async()=>{
  const m=sample(),args=['-c','copy'],options={stage:'mux'};
  await assert.rejects(runSpareCopy(m,['-c:v','libx264'],options),{code:'COPY_DEFERRED'});
  let recording=false;
  m.isRecording=()=>recording;
  m.processInternal=async(_,{signal})=>{
    recording=true;
    await once(signal,'abort');
  };
  const tick=setTimeout(()=>{},2500);
  try{
    const pending=runSpareCopy(m,args,options);
    await assert.rejects(runSpareCopy(m,args,options),{code:'COPY_DEFERRED'});
    await assert.rejects(pending,{name:'AbortError'});
    assert.equal(m.spareCopy,null);
  }finally{clearTimeout(tick);}
});

test('two local MP4s preserve every packet through concurrent packaging, interrupted copy and a rejected pipe', {timeout:120000},async t=>{
  const dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-remux-'));
  const file=path.join(dir,'synthetic.flv'),store=new Store(path.join(dir,'data')),ingest=new Ingestor(store);
  const media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});
  store.projectRoot=dir;
  t.after(async()=>{
    media.close();await media.waitForSaves();await media.renderCache.close();ingest.stop();store.close();
    await fs.rm(dir,{recursive:true,force:true});
  });
  // Exercise hardware scheduling deterministically even on CPU-only CI.
  // All codecs, copies, source readers, checks and cancellations are real.
  media.selectExportEncoder=async()=>({id:'libx264',label:'CI',hardware:true,args:['-preset','ultrafast','-crf','20','-threads','1']});
  store.setting(DANMAKU_STYLE_SETTING,{...DEFAULT_DANMAKU_STYLE,fps:30});
  exec(ffmpeg,'-f','lavfi','-i','testsrc2=size=144x128:rate=15','-f','lavfi','-i','sine=frequency=554:sample_rate=48000',
    '-t','302','-c:v','libx264','-g','30','-bf','0','-preset','ultrafast','-c:a','aac','-f','flv','-y',file);
  const session=store.createSession({status:'finished'}),source=store.addSource(session.id,file,0,session.created,true);
  await fs.writeFile(source.xml,'<i><d p="250,1,25,16777215,0,0,123,0">检查最后一段</d></i>');
  for(let i=0;i<120&&store.sources(session.id)[0].closed!==2;i++)await ingest.tick();
  assert.equal(store.sources(session.id)[0].closed,2);
  const work=media.work.bind(media),run=media.processInternal.bind(media);
  const renderer=media.renderer,renderParts=renderer.renderForegroundParts.bind(renderer),draw=renderer.renderVideo.bind(renderer);
  media.work=()=>{};
  const render=async (mode,single=false)=>{
    let spare=0,started=0,cancellation;
    const cancelled=Promise.withResolvers(),complete=Promise.withResolvers(),mux=Promise.withResolvers();
    const early=['overlap','cancel','reject','mismatch'].includes(mode);
    // Force both orders without assuming the tiny clips take longer than
    // disk I/O. Keep the real copy and encoding processes concurrent.
    renderer.renderForegroundParts=async(plan,parts,dir,options)=>{
      renderer.renderVideo=async(...args)=>{
        const result=await draw(...args);
        if(early){
          assert.ok(await options.overlap.clean());
          if(path.basename(args[4])==='part-5.mp4'){
            await mux.promise;
            if(mode==='mismatch'){
              // A late block has exactly the same pictures on a different MP4 clock.
              const temp=path.join(dir,'clock.mp4');
              exec(ffmpeg,'-i',args[4],'-map','0:v:0','-an','-c:v','copy','-video_track_timescale','90000','-movie_timescale','60000','-y',temp);
              await fs.rename(temp,args[4]);
              renderer.encodedInfo.delete(args[4]);
            }
          }
        }
        return result;
      };
      try{return await renderParts(plan,parts,dir,options);}
      finally{complete.resolve();}
    };
    media.idlePolicy.resources=mode==='reference'?async()=>({cores:4,total:8*1024**3,available:4*1024**3}):resources;
    media.processInternal=async(args,options)=>{
      if(args.includes('-frames:v'))started++;
      if(options.spareCopy){
        spare++;
        if(options.stage==='mux')mux.resolve();
        if(mode==='late'&&options.stage==='copy'){
          await run(args,options);
          await complete.promise;
          return;
        }
        if(mode==='reject'&&options.stage==='mux')throw Error('pipe protocol not supported');
        if(mode==='cancel'&&options.stage==='mux'){
          const jobId=media.exportContext.getStore().job.id;
          cancellation=cancelled.promise;
          setImmediate(()=>media.cancelExport(jobId).then(cancelled.resolve,cancelled.reject));
        }
        if(mode==='pressure'&&options.stage==='copy')setImmediate(()=>media.spareCopy?.abort());
      }
      return run(args,options);
    };
    const item=await media.enqueue(session.id,{scope:'full',mode:single?'danmaku':'dual',exportDirectory:path.join(dir,'exports')},{autoPost:session.id});
    await work();
    if(mode==='cancel'){
      assert.ok(cancellation,'the validation barrier must have started');
      await cancellation;
      const row=store.get('SELECT * FROM jobs WHERE id=?',item.id);
      assert.equal(row.status,'cancelled');
      assert.equal(media.children.size,0);
      assert.ok(!media.spareCopy);
      assert.equal(media.exportOperations.size,0);
      assert.equal(JSON.parse(row.data).publishedFiles,undefined);
      return;
    }
    const row=store.get('SELECT * FROM jobs WHERE id=?',item.id);
    assert.equal(row.status,'done',row.error);
    const data=JSON.parse(row.data);
    assert.equal(data.preparationFallback,undefined);
    assert.equal(started,6,'an optional packaging miss must never re-encode video');
    if(mode==='mismatch'){
      assert.equal(data.performance.prefixRestarted,true);
      assert.equal(data.performance.remuxedBlocks,1);
      assert.equal(data.performance.conflicts.count,1);
      assert.equal(data.performance.conflicts.samples[0].block,6);
      assert.deepEqual(data.performance.conflicts.samples[0].fields,['时间基']);
      assert.equal(data.performance.blockFallback,undefined);
      assert.equal(data.performance.compatibilityRepairs,undefined);
      assert.equal(data.performance.route,'prepared-v9');
    }
    if(mode==='reference')assert.equal(spare,0);
    else assert.ok(spare>0);
    assert.equal(!!data.performance.parallelMux,mode==='overlap',JSON.stringify(data.performance));
    if(single)assert.equal(!!data.performance.parallelAudio,mode==='overlap',JSON.stringify(data.performance));
    else assert.equal(!!data.performance.parallelClean,['overlap','reject','late','mismatch'].includes(mode));
    assert.ok(!media.spareCopy);
    assert.equal(media.children.size,0);
    return (single?[row.file]:[row.file,data.output.danmakuFile]).map(packets);
  };
  await render('cancel');
  const [ordinary]=await render('reference',true),[faster]=await render('overlap',true);
  assert.equal(ordinary.length,faster.length);
  assert.equal(faster.findIndex((p,i)=>p!==ordinary[i]),-1);
  const expected=await render('reference');
  for(const mode of ['overlap','mismatch','pressure','reject','late']){
    const actual=await render(mode);
    for(let i=0;i<expected.length;i++){
      assert.equal(actual[i].length,expected[i].length);
      assert.equal(actual[i].findIndex((p,n)=>p!==expected[i][n]),-1,mode+' stream '+i);
    }
  }
});
