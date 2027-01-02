import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {Store} from '../server/store.js';
import {Ingestor,tags,timestamp} from '../server/ingest.js';
import {Media} from '../server/media.js';
import {softwareEncoder} from '../server/export-encoding.js';
import {cachedVideoIndex,splitCachedVideo} from '../server/cached-video-slice.js';
import {patchIntervals} from '../server/comment-patch.js';
import {DANMAKU_STYLE_SETTING} from '../shared/danmaku-style.js';
import {sourceReaderCount} from '../server/storage-files.js';

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
const run=(tool,args,encoding='utf8')=>execFileSync(tool,args,{encoding,windowsHide:true,maxBuffer:64*1024*1024});
const frames=file=>run(ffmpeg,['-v','error','-i',file,'-map','0:v:0','-f','framemd5','-']).split('\n').filter(s=>s&&!s.startsWith('#')).map(s=>s.split(',').at(-1).trim());
const audioPackets=file=>JSON.parse(run(ffprobe,['-v','error','-select_streams','a:0','-show_packets','-show_data_hash','sha256','-show_entries','packet=pts_time,data_hash','-of','json',file])).packets;
const info=file=>JSON.parse(run(ffprobe,['-v','error','-show_entries','stream=codec_type,r_frame_rate,nb_frames,start_time,duration:format=duration','-of','json',file]));
function rms(file,from,to){
  const pcm=run(ffmpeg,['-v','error','-i',file,'-map','0:a:0','-ar','48000','-ac','1','-f','f32le','-'],null);let sum=0,count=0;
  for(let i=Math.round(from*48000);i<Math.min(Math.round(to*48000),pcm.length/4);i++){sum+=pcm.readFloatLE(i*4)**2;count++;}
  return Math.sqrt(sum/Math.max(1,count));
}
async function fixture(t,{duration=14,fps=60,count=1,delay=0,bframes=0,gap=false,prepare=true,threads}={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bili-cached-export-'));
  const store=new Store(path.join(root,'data'));store.projectRoot=root;
  const session=store.createSession({status:'finished'}),ingest=new Ingestor(store);
  const media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software',renderCacheOptions:{minFreeBytes:0,maxBytes:1024**3}});media.work=async()=>{};
  t.after(async()=>{media.close();await media.waitForSaves();store.close();assert.ok(path.basename(root).startsWith('bili-cached-export-'));await fs.rm(root,{recursive:true,force:true});});
  if(threads)media.exportEncoder=Promise.resolve({...softwareEncoder(),threads});
  store.setting(DANMAKU_STYLE_SETTING,{size:.6,opacity:100,speed:1,fps});
  const files=[];
  for(let i=0;i<count;i++){
    const file=path.join(root,`source-${i}.flv`);files.push(file);
    run(ffmpeg,['-v','error','-f','lavfi','-i','color=c=black:size=320x180:rate=30','-itsoffset',String(delay),'-f','lavfi','-i',`sine=frequency=${440+i*220}:sample_rate=48000`,
      '-t',String(duration),'-c:v','libx264','-preset','veryfast','-g','30','-bf',String(bframes),'-pix_fmt','yuv420p','-c:a','aac','-y',file]);
    if(gap){const bytes=await fs.readFile(file);await fs.writeFile(file,Buffer.concat([bytes.subarray(0,13),...tags(bytes.subarray(13)).items.filter(({tag})=>!(tag[0]===8&&tag[12]===1&&timestamp(tag)>=1200&&timestamp(tag)<1700)).map(({tag})=>tag)]));}
    const source=store.addSource(session.id,file,i?store.session(session.id).duration+5:0,session.created,true);
    await fs.writeFile(source.xml,'<i>'+[.4,3,5,9,11].map(time=>`<d p="${time},1,25,16777215,0,0,0,0">CACHE ${time}</d>`).join('')+'</i>');
    for(let n=0;n<4;n++)await ingest.tick();
  }
  const calls=[],renders=[],process=media.process.bind(media),render=media.renderer.renderVideo.bind(media.renderer);
  media.process=(args,options)=>{calls.push(args);return process(args,options);};
  media.renderer.renderVideo=async(plan,source,from,to,file,options)=>{renders.push([from,to]);return render(plan,source,from,to,file,options);};
  if(prepare)for(let n=0;n<30;n++)if((await media.prepareNext(session.id,{})).done)break;
  calls.length=0;renders.length=0;
  const exported=async(options={})=>{const job=await media.enqueue(session.id,{scope:'full',mode:'danmaku',exportDirectory:path.join(root,'exports'),...options});return {job,file:await media.exportJob(job)};};
  const cacheFile=async(index=0)=>{
    const plan=await media.renderer.describe(session.id,store.edit(session.id));
    const lease=await media.renderCache.acquire(await media.renderer.spec(plan,plan.blocks[index]));assert.ok(lease);const file=lease.file;await lease.release();return file;
  };
  return {root,store,session,media,calls,renders,files,exported,cacheFile,process};
}

test('legacy cache slice planning requires exact no-B-frame timestamps and independently decodable intervals',()=>{
  const packets=Array.from({length:840},(_,i)=>({pts_time:String(i/60),dts_time:String(i/60),flags:i%120?'___':'K__'}));
  const metadata={codec:'h264',bFrames:0,fps:60,frames:840,encodingSignature:'verified'};
  const index=cachedVideoIndex(metadata,packets,60);assert.ok(index);
  const part={startMs:0,from:3.25,to:11.75,cacheFile:'cache.mp4'};
  assert.deepEqual(splitCachedVideo(part,index,60).map(p=>[p.from,p.to,!!p.reuse]),[[3.25,4,false],[4,10,true],[10,11.75,false]]);
  assert.equal(cachedVideoIndex({...metadata,bFrames:2},packets,60),null);
  assert.equal(cachedVideoIndex(metadata,packets.map((p,i)=>i===200?{...p,pts_time:'4'}:p),60),null);
  assert.equal(cachedVideoIndex(metadata,packets.map((p,i)=>i? p:{...p,flags:'___'}),60),null);
  assert.equal(splitCachedVideo({...part,from:1,to:1.5},index,60),null);
});

for(const bframes of [0,3])test('a precise baked cut copies the interior and renders both edges with source B frames='+bframes,async t=>{
  const f=await fixture(t,{bframes}),cache=await f.cacheFile(),reference=frames(cache);
  const result=await f.exported({scope:'clips',ranges:[{start:3.25,end:11.75}]});
  assert.equal(result.job.preparationFallback,undefined);assert.equal(result.job.reusedVideoSeconds,6);assert.equal(result.job.renderedVideoSeconds,2.5);
  assert.deepEqual(f.renders,[[3.25,4],[10,11.75]]);
  const actual=frames(result.file);assert.equal(actual.length,510);
  assert.deepEqual(actual.slice(45,405),reference.slice(240,600),'every copied decoded frame must remain identical');
  assert.ok(Math.abs(Number(info(result.file).format.duration)-8.5)<.05);
  run(ffmpeg,['-v','error','-xerror','-i',result.file,'-f','null','-']);
});

test('30 fps precise cuts retain their exact frame count and cached interior',async t=>{
  const f=await fixture(t,{fps:30}),result=await f.exported({scope:'clips',ranges:[{start:3.1,end:11.9}]});
  assert.equal(result.job.reusedVideoSeconds,4);assert.ok(Math.abs(result.job.renderedVideoSeconds-4.8)<.000001);
  assert.equal(frames(result.file).length,264);assert.equal(info(result.file).streams.find(s=>s.codec_type==='video').r_frame_rate,'30/1');
});

test('a precise cut after a reconnect uses the source global frame origin without shifting pictures',async t=>{
  const f=await fixture(t,{count:2}),source=f.store.sources(f.session.id)[1],cache=await f.cacheFile(1),reference=frames(cache);
  const result=await f.exported({scope:'clips',ranges:[{start:source.start+3.25,end:source.start+11.75}]});
  assert.equal(result.job.preparationFallback,undefined);assert.equal(result.job.reusedVideoSeconds,6);
  const actual=frames(result.file);assert.equal(actual.length,510);assert.deepEqual(actual.slice(45,405),reference.slice(240,600));
  run(ffmpeg,['-v','error','-xerror','-i',result.file,'-f','null','-']);
});

test('unsafe or failed cache slices rebuild only the affected interval from original pictures',async t=>{
  const f=await fixture(t);let fail=true;
  f.media.process=(args,options)=>{f.calls.push(args);if(fail&&args.includes('-ss')&&args[args.indexOf('-c:v')+1]==='copy'){fail=false;throw new Error('injected slice rejection');}return f.process(args,options);};
  const result=await f.exported({scope:'clips',ranges:[{start:3.25,end:11.75}]});
  assert.equal(result.job.preparationFallback,undefined);assert.equal(result.job.reusedVideoSeconds,0);assert.equal(result.job.renderedVideoSeconds,8.5);
  assert.equal(frames(result.file).length,510);assert.equal(f.renders.length,3);
});

test('a changed style cannot reuse pixels from the old prepared profile',async t=>{
  const f=await fixture(t);f.store.setting(DANMAKU_STYLE_SETTING,{size:1.5,opacity:75,speed:1,fps:60});f.media.invalidatePreparation(f.session.id);
  const result=await f.exported({scope:'clips',ranges:[{start:3.25,end:11.75}]});
  assert.equal(result.job.reusedVideoSeconds,0);assert.equal(result.job.renderedVideoSeconds,8.5);assert.equal(f.renders.length,1);
});

test('full baked export copies leading AAC at a late first video keyframe without another video encode',async t=>{
  const f=await fixture(t,{duration:3.2}),result=await f.exported();
  assert.equal(result.job.audioStreamCopy,true);assert.equal(result.job.audioCopyFallback,undefined);assert.equal(f.renders.length,0);
  assert.ok(!f.calls.some(a=>a.includes('flac')||a[a.indexOf('-c:a')+1]==='aac'));
  const source=f.store.sources(f.session.id)[0],expected=audioPackets(f.files[0]).filter(p=>Number(p.pts_time)<source.duration);
  assert.deepEqual(audioPackets(result.file).map(p=>p.data_hash),expected.map(p=>p.data_hash));
  assert.equal(Number(audioPackets(result.file)[0].pts_time),0);
});

test('compatible continuous AAC sources join once while retaining every selected packet',async t=>{
  const f=await fixture(t,{duration:3.2,count:2}),result=await f.exported(),sources=f.store.sources(f.session.id);
  assert.equal(result.job.audioStreamCopy,true);assert.equal(result.job.audioCopyFallback,undefined);assert.equal(f.renders.length,0);
  const expected=f.files.flatMap((file,i)=>audioPackets(file).filter(p=>Number(p.pts_time)<sources[i].duration));
  assert.deepEqual(audioPackets(result.file).map(p=>p.data_hash),expected.map(p=>p.data_hash));
  assert.ok(!f.calls.some(a=>a.includes('flac')));
  run(ffmpeg,['-v','error','-xerror','-i',result.file,'-f','null','-']);
});

test('an internal audio gap repairs the audio while preserving every prepared video block',async t=>{
  const f=await fixture(t,{duration:3.2,gap:true}),result=await f.exported();
  assert.match(result.job.audioCopyFallback,/空缺|跳变/);assert.equal(f.renders.length,0);
  assert.ok(f.calls.some(a=>a.includes('flac')));assert.ok(rms(result.file,1.3,1.45)<.002);assert.ok(rms(result.file,2,2.2)>.04);
});

test('nonzero audio onset after a reconnect retains silence through the exact repair path',async t=>{
  const f=await fixture(t,{duration:3.2,count:2,delay:.12,bframes:2}),result=await f.exported(),boundary=f.store.sources(f.session.id)[0].duration;
  assert.match(result.job.audioCopyFallback,/前置静音/);assert.equal(f.renders.length,0);
  assert.ok(rms(result.file,boundary+.02,boundary+.08)<.002);
  assert.ok(rms(result.file,boundary+.3,boundary+.5)>.04);
});

test('cancelling a cache slice drains every worker and releases cache and source leases',async t=>{
  const f=await fixture(t),job=await f.media.enqueue(f.session.id,{scope:'clips',mode:'danmaku',ranges:[{start:3.25,end:11.75}],exportDirectory:path.join(f.root,'exports')});
  f.media.process=async(args,options)=>{const value=await f.process(args,options);if(args.includes('-ss')&&args[args.indexOf('-c:v')+1]==='copy')f.media.exportOperations.get(job.id).controller.abort();return value;};
  await assert.rejects(f.media.exportJob(job),{code:'EXPORT_CANCELLED'});
  assert.equal(f.media.children.size,0);assert.equal(f.media.renderCache.busySession(f.session.id),false);
  for(const source of f.store.sources(f.session.id))assert.equal(sourceReaderCount(f.store,source.id),0);
  await assert.rejects(fs.stat(job.output.danmakuFile),{code:'ENOENT'});
});

test('only opted-in closed GOPs can reorder pictures, and each cut needs a complete presentation interval',()=>{
  const order=[0,2,1,4,3,5,7,6,9,8];
  const packets=order.map((n,i)=>({pts_time:String(n/60),dts_time:String((i-1)/60),flags:i%5?'___':'K__'}));
  const info={codec:'h264',bFrames:1,fps:60,frames:10,encodingSignature:'closed',videoStreams:1,audioStreams:0,startTime:0,duration:10/60};
  const index=(data,metadata=info)=>cachedVideoIndex(metadata,data,60,1);
  assert.deepEqual(index(packets).keys,[0,5]);
  assert.equal(cachedVideoIndex(info,packets,60),null);
  for(const change of [{bFrames:2},{audioStreams:1},{duration:.16},{startTime:.01},{frames:9}])
    assert.equal(index(packets,{...info,...change}),null);
  for(const change of [{pts_time:'0'},{pts_time:'.023'},{dts_time:'0'},{pts_time:null},{flags:'K__'},{flags:'_D_'},{flags:'__C'}])
    assert.equal(index(packets.map((p,i)=>i===3?{...p,...change}:p)),null);
  const crossing=structuredClone(packets);
  [crossing[4].pts_time,crossing[6].pts_time]=[crossing[6].pts_time,crossing[4].pts_time];
  assert.equal(index(crossing),null,'presentation intervals may not cross the next key');
  for(const value of [null,undefined,' ','N/A',false,Infinity])
    assert.equal(index([{...packets[0],pts_time:value},...packets.slice(1)]),null);
});

for(const fps of [30,60])test(fps+' fps software cut keeps its single-frame and two-frame edges around a copied interval',async t=>{
  const f=await fixture(t,{fps,threads:fps===30?1:2}),cache=await f.cacheFile(),reference=frames(cache);
  const start=4-1/fps,end=12+2/fps;
  const result=await f.exported({scope:'clips',ranges:[{start,end}]});
  assert.equal(result.job.preparationFallback,undefined);
  assert.equal(result.job.reusedVideoSeconds,8);
  assert.equal(Math.round(result.job.renderedVideoSeconds*fps),3);
  const actual=frames(result.file),meta=await f.media.probe(result.file);
  assert.equal(actual.length,8*fps+3);
  assert.deepEqual(actual.slice(1,-2),reference.slice(4*fps,12*fps));
  assert.equal(meta.bFrames,1);
  const packets=await f.media.probePackets(result.file);
  assert.ok(packets.every((p,i)=>Math.abs(Number(p.dts_time)-(i-1)/fps)<.00001));
  assert.ok(packets.map(p=>Number(p.pts_time)).sort((a,b)=>a-b).every((pts,i)=>Math.abs(pts-i/fps)<.00001));
  run(ffmpeg,['-v','error','-xerror','-i',result.file,'-f','null','-']);
});

test('pre-upgrade software cache and interrupted jobs keep their AVC configuration across a profile change',async t=>{
  const f=await fixture(t,{prepare:false}),{media,session,store}=f;
  const describe=recovery=>media.renderer.describe(session.id,{...store.edit(session.id),processingRecovery:recovery});
  const old=await describe({route:'prepared-v9'}),compact=await describe();
  const clean=await media.renderer.describe(session.id,{...store.edit(session.id),mode:'clean'});
  const checkpoint=await media.renderer.describe(session.id,store.edit(session.id),compact.profile.encoder,{cpuCheckpoints:true});
  assert.equal(clean.profile.reorderFrames,undefined);
  assert.equal(checkpoint.profile.reorderFrames,undefined);
  assert.deepEqual(clean.profile.arguments,old.profile.arguments);
  assert.equal(checkpoint.profile.arguments.includes('-bf'),false);
  assert.equal(old.profile.reorderFrames,undefined);
  assert.equal(compact.profile.reorderFrames,1);
  assert.notEqual(old.profileHash,compact.profileHash);
  const lease=await media.renderer.acquire(old,old.blocks[0]);
  try{assert.equal((await media.probe(lease.file)).bFrames,0);}
  finally{await lease.release();}
  assert.equal((await describe()).profileHash,old.profileHash);
  assert.equal((await describe({route:'prepared-v9',reorderFrames:1})).profileHash,compact.profileHash);
  const result=await f.exported({scope:'clips',ranges:[{start:3.25,end:11.75}]});
  assert.equal(result.job.preparationFallback,undefined);
  assert.equal(result.job.reusedVideoSeconds,6);
  assert.equal((await media.probe(result.file)).bFrames,0);
});

test('513 small blocks retain their verified clock after eviction without a cascade of probes',async t=>{
  const f=await fixture(t,{prepare:false,fps:30}),{media,session,store,root}=f;
  const plan=await media.renderer.describe(session.id,store.edit(session.id));
  const source=plan.sources[0],template=path.join(root,'unit.mp4'),renderer=media.renderer;
  const meta=await renderer.renderVideo(plan,source,0,12,template);
  assert.equal(meta.bFrames,1);
  const parts=[];
  for(let i=0;i<513;i++){
    const file=path.join(root,'cache-'+i+'.mp4');
    await fs.copyFile(template,file);
    parts.push({source,file,from:0,to:12,cached:true});
    if(i)renderer.encodedInfo.set(file,meta);
  }
  renderer.encodedInfo.delete(template);
  const probe=media.probe.bind(media);
  let probes=0;
  media.probe=(file,options)=>{probes++;return probe(file,options);};
  const {files,reusedSeconds}=await renderer.renderForegroundParts(plan,parts,root);
  assert.equal(reusedSeconds,6156);
  assert.equal(probes,1);
  assert.ok(!renderer.encodedInfo.has(parts[1].file));
  await renderer.mux(files,null,'many.mp4',root,'many.txt',30);
  assert.equal(probes,2,'one fresh probe verifies the final MP4');
  const joined=path.join(root,'many.mp4');
  assert.equal((await media.probe(joined)).frames,6156*30);
  const packets=run(ffprobe,['-v','error','-select_streams','v:0','-show_entries','packet=pts,dts','-of','csv=p=0',joined])
    .trim().split('\n').map(row=>row.split(',').map(Number));
  assert.equal(packets.length,6156*30);
  assert.ok(packets.every(([,dts],i)=>dts===(i-1)*2000));
  assert.ok(packets.map(([pts])=>pts).sort((a,b)=>a-b).every((pts,i)=>pts===i*2000));
});

test('a corrupt copied presentation interval is replaced locally without invalidating the cached source',async t=>{
  const f=await fixture(t),cache=await f.cacheFile(),reference=frames(cache);
  const probe=f.media.probePackets.bind(f.media);
  let injected=false;
  f.media.probePackets=async(file,options)=>{
    const packets=await probe(file,options);
    if(file!==cache&&!injected){
      injected=true;
      packets[2].pts_time=packets[1].pts_time;
    }
    return packets;
  };
  const result=await f.exported({scope:'clips',ranges:[{start:3.25,end:11.75}]});
  assert.ok(injected);
  assert.equal(result.job.preparationFallback,undefined);
  assert.equal(result.job.reusedVideoSeconds,0);
  assert.equal(result.job.renderedVideoSeconds,8.5);
  assert.equal(frames(result.file).length,510);
  assert.deepEqual(frames(cache),reference);
  assert.equal(f.media.renderCache.busySession(f.session.id),false);
});

test('small AVC input can use one decoder without changing the encoded frame sequence or encoder budget',async t=>{
  const f=await fixture(t,{duration:4.2,prepare:false}),{media,session,store,root}=f;
  const plan=await media.renderer.describe(session.id,store.edit(session.id));
  const render=async(info,name)=>{
    f.calls.length=0;
    const file=path.join(root,name);
    await media.renderer.renderVideo({...plan,info},plan.sources[0],0,4,file);
    const args=f.calls.find(a=>a.includes('libx264'));
    assert.ok(!args.includes('-stats_period'));
    return {input:args[args.indexOf('-threads')+1],encoder:args[args.lastIndexOf('-threads')+1],frames:frames(file)};
  };
  const small=await render(plan.info,'one.mp4');
  const unknown=await render({...plan.info,bFrames:undefined},'usual.mp4');
  assert.equal(small.input,'1');
  assert.equal(unknown.input,String(media.idlePolicy.threads));
  assert.equal(small.encoder,unknown.encoder);
  assert.deepEqual(small.frames,unknown.frames);
});

test('longer Mac key intervals keep comment corrections and precise cuts inside measured decode boundaries',()=>{
  const frames=1800,fps=60;
  const keys=[0,300,600,747,1047,1347,1647];
  const packets=Array.from({length:frames},(_,i)=>({pts_time:i/fps,dts_time:i/fps,flags:keys.includes(i)?'K__':'___'}));
  const index=cachedVideoIndex({codec:'h264',bFrames:0,fps,frames,encodingSignature:'mac'},packets,fps);
  assert.deepEqual(index.keys,keys);
  const part={startMs:0,from:6,to:25,cacheFile:'sealed.mp4'};
  assert.deepEqual(splitCachedVideo(part,index,fps).map(p=>[p.from,p.to,!!p.reuse]),
    [[6,10,false],[10,1347/fps,true],[1347/fps,25,false]]);
  const result=patchIntervals(index,[13],fps);
  assert.equal(result.redraw,300);
  assert.deepEqual(result.spans.filter(s=>s.changed),[{first:747,last:1047,changed:true}]);
});

test('native Mac preparation reuses the full file and the interior of a frame-accurate clip',
  {skip:process.platform!=='darwin',timeout:90000},async t=>{
    const f=await fixture(t,{prepare:false,bframes:2});
    f.media.exportAcceleration='auto';
    const encoder=await f.media.selectExportEncoder();
    if(encoder.id!=='h264_videotoolbox')return t.skip('VideoToolbox hardware unavailable');
    await f.media.prepareNext(f.session.id,{});
    const cache=await f.cacheFile(),source=frames(cache);
    const meta=await f.media.probe(cache),packets=await f.media.probePackets(cache);
    const index=cachedVideoIndex(meta,packets,60);
    assert.ok(index);assert.equal(meta.bFrames,0);
    assert.ok(index.keys.every((k,i)=>k-(index.keys[i-1]??0)<=300));
    assert.ok(f.calls.some(args=>args.includes('-g')&&args[args.indexOf('-g')+1]==='300'));
    const plan=await f.media.renderer.describe(f.session.id,f.store.edit(f.session.id));
    const live={tailSeconds:90,blockSeconds:30,catchUp:true,pace:{mode:'hardware',readRate:6,maxPixels:1920*1080}};
    const fast=await f.media.renderer.renderVideo({...plan,live},plan.sources[0],0,4,path.join(f.root,'burst.mp4'));
    const args=f.calls.findLast(cmd=>cmd.includes('-readrate'));
    assert.equal(args[args.indexOf('-g')+1],'120');
    assert.equal(args[args.indexOf('-readrate')+1],'6');
    assert.equal(plan.profile.arguments[plan.profile.arguments.indexOf('-g')+1],'300');
    assert.equal(fast.frames,240);assert.equal(fast.encodingSignature,meta.encodingSignature);
    const whole=await f.exported();
    assert.equal(whole.job.preparationFallback,undefined);
    assert.equal(whole.job.renderedVideoSeconds,0);
    assert.deepEqual(frames(whole.file),source);
    const from=3.25,to=11.75;
    const spans=splitCachedVideo({startMs:0,from,to,cacheFile:cache},index,60);
    const inner=spans?.find(p=>p.reuse);assert.ok(inner);
    const cut=await f.exported({scope:'clips',ranges:[{start:from,end:to}]});
    assert.equal(cut.job.preparationFallback,undefined);
    assert.equal(Math.round(cut.job.reusedVideoSeconds*60),inner.reuse.frames);
    const pictures=frames(cut.file);
    assert.equal(pictures.length,Math.round((to-from)*60));
    const start=Math.round((inner.from-from)*60),first=Math.round(inner.from*60);
    assert.deepEqual(pictures.slice(start,start+inner.reuse.frames),source.slice(first,first+inner.reuse.frames));
  });

test('Mac export repairs a hardware block missing three packets without losing its prepared neighbor',
  {skip:process.platform!=='darwin',timeout:120000},async t=>{
    const f=await fixture(t,{duration:125,prepare:false});
    f.media.exportAcceleration='auto';
    const encoder=await f.media.selectExportEncoder();
    if(encoder.id!=='h264_videotoolbox')return t.skip('VideoToolbox hardware unavailable');
    const prepared=await f.media.prepareNext(f.session.id,{ranges:[{start:0,end:60}]});
    assert.equal(prepared.preparedSeconds,60);
    const cache=await f.cacheFile(),identity=await fs.stat(cache,{bigint:true});
    const inspect=f.media.probe.bind(f.media);
    let damaged;
    f.media.probe=async(file,options)=>{
      const good=await inspect(file,options);
      if(damaged||good.frames!==3600||!/^part-\d+\.mp4$/.test(path.basename(file)))return good;
      // Drop three actual packets inside the block, preserving duration
      // and the codec header. Never edit a cache file or an original.
      assert.ok(file.startsWith(f.root+path.sep)&&file!==cache);
      damaged=file;
      const shorter=path.join(f.root,'lost-three.mp4');
      run(ffmpeg,['-nostdin','-v','error','-i',file,'-map','0:v:0','-c:v','copy','-bsf:v',
        'noise=drop=between(n\\,150\\,152)','-video_track_timescale','60000','-movie_timescale','60000',shorter]);
      await fs.rename(shorter,file);
      const actual=await inspect(file,options);
      assert.equal(actual.frames,3597);assert.equal(actual.duration,60);
      return actual;
    };
    f.renders.length=0;
    const {job,file}=await f.exported();
    t.diagnostic(JSON.stringify({damaged:!!damaged,renders:f.renders,encoder:job.encoder,route:job.performance.route,
      reused:job.reusedVideoSeconds,repaired:job.performance.frameRepairSeconds,fallback:job.preparationFallback?.slice(0,80)}));
    assert.ok(damaged);assert.equal(job.preparationFallback,undefined);
    assert.equal(job.encoder,'h264_videotoolbox');assert.equal(job.performance.route,'prepared-v9');
    assert.equal(job.reusedVideoSeconds,60);assert.equal(job.performance.shortFrames,3);
    assert.equal(job.performance.frameRepairSeconds,60);
    assert.deepEqual(f.renders.filter(([from])=>from<120),[[60,120],[60,90],[90,120]]);
    assert.equal((await fs.stat(cache,{bigint:true})).mtimeNs,identity.mtimeNs);
    const video=info(file).streams.find(v=>v.codec_type==='video');
    assert.equal(Number(video.nb_frames),Math.round(job.performance.durationSeconds*60));
    run(ffmpeg,['-nostdin','-v','error','-xerror','-i',file,'-f','null','-']);
  });
