import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/store.js';
import { Ingestor } from '../server/ingest.js';
import { LinkmicIndex } from '../server/linkmic.js';
import { Media } from '../server/media.js';
import { GiftIcons, giftIconKey } from '../server/gift-icons.js';
import { saveGift, giftFromXml } from '../server/gifts.js';
import { AutoPost } from '../server/auto-post.js';
import { DEFAULT_GIFT_STYLE } from '../shared/gifts.js';
import { exportMetrics } from '../server/export-metrics.js';
import { giftArtwork } from '../server/gift-render.js';
import { giftTimeline } from '../shared/gift-layout.js';

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
const ff=(...args)=>execFileSync(ffmpeg,['-v','error',...args],{maxBuffer:16*1024**2});
const videoHash=file=>ff('-i',file,'-map','0:v','-c:v','copy','-bsf:v','h264_mp4toannexb','-f','hash','-').toString();
const hasRed=(file,time)=>{
  const pixels=ff('-ss',String(time),'-i',file,'-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','-');
  return pixels.some((v,i)=>i%3===0&&v>150&&v>pixels[i+1]*2&&v>pixels[i+2]*2);
};

async function fixture(t,{duration=12,blockSeconds=4}={}){
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-gift-cache-'));
  const file=path.join(root,'capture.flv'),store=new Store(path.join(root,'data'));
  store.defaultExportRoot=path.join(root,'exports');
  const ingest=new Ingestor(store);
  const media=new Media(store,{ffmpeg,ffprobe,renderBlockSeconds:blockSeconds,exportAcceleration:'software',
    renderCacheOptions:{minFreeBytes:0,maxBytes:1024**3}});
  const run=media.work.bind(media);media.work=()=>{};
  t.after(async()=>{
    media.close();await media.waitForSaves();await media.renderCache.close();
    ingest.stop();store.giftIcons?.close();store.close();
    await fs.rm(root,{recursive:true,force:true});
  });
  ff('-f','lavfi','-i','color=c=0x101820:size=320x180:rate=30','-f','lavfi','-i',
    'sine=frequency=481:sample_rate=48000','-t',String(duration),'-c:v','libx264','-bf','0',
    '-g','30','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-f','flv','-y',file);
  const session=store.createSession({room:123,status:'finished',title:'fixture',created:new Date(Date.now()+30000).toISOString()});
  const source=store.addSource(session.id,file,0,session.created,true);
  for(let tick=0;tick<20&&store.sources(session.id)[0].closed!==2;tick++)await ingest.tick();
  assert.equal(store.sources(session.id)[0].closed,2);
  const icon='https://i0.hdslb.com/bfs/live/cached-red.png';
  const image=color=>ff('-f','lavfi','-i','color=c='+color+':size=96x96','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1');
  const setIcon=color=>store.run('INSERT OR REPLACE INTO gift_icons VALUES(?,?,?)',giftIconKey(icon),image(color),Date.now());
  setIcon('red');
  const gift=(at,index)=>saveGift(store,giftFromXml('gift',{ts:String(at),platform:'douyin',user:'观众',giftname:'花束',giftcount:'3',total_price:'20',icon},source,index));
  gift(.35,1);
  store.giftIcons=new GiftIcons(store,{ffmpeg,request:()=>assert.fail('no network access')});
  store.setting('gift-style',{...DEFAULT_GIFT_STYLE,export:true});
  const prepare=async()=>{
    for(let i=0;i<30;i++)if((await media.prepareNext(session.id)).done)return;
    assert.fail('preparation stalled');
  };
  const enqueue=async input=>media.enqueue(session.id,{scope:'full',mode:'dual',...input},{autoPost:session.id});
  const result=id=>{
    const row=store.get('SELECT * FROM jobs WHERE id=?',id);
    assert.equal(row.status,'done',row.error);return {...JSON.parse(row.data),file:row.file};
  };
  // The FLV clock includes the last AAC packet. Derive the expected number
  // of frames from the ingested timeline instead of the lavfi input length.
  const frames=Math.round(store.session(session.id).duration*60);
  assert.ok(Math.abs(frames-duration*60)<=2);
  return {root,file,media,session,source,store,run,prepare,enqueue,result,setIcon,gift,frames};
}

test('prepared dual exports reuse only the blocks with identical local artwork, visibility and frozen edits',async t=>{
  const f=await fixture(t);
  const remote=f.store.giftIcons.snapshot;
  f.store.giftIcons.snapshot=()=>assert.fail('preparation must only inspect the local cache');
  await f.prepare();
  f.store.giftIcons.snapshot=remote;
  const job=await f.enqueue();
  f.setIcon('blue');
  await f.run();
  const original=f.result(job.id);
  assert.equal(Math.round(original.reusedVideoSeconds*60),f.frames);
  assert.equal(original.renderedVideoSeconds,0);
  assert.equal(original.performance.cacheRatio,1);
  assert.equal(original.cleanStreamCopy,true);assert.equal(original.audioStreamCopy,true);
  assert.equal(videoHash(original.file),videoHash(f.file));
  assert.equal(hasRed(original.file,1),false);
  assert.equal(hasRed(original.output.danmakuFile,1),true);
  assert.equal(hasRed(original.output.danmakuFile,4.1),true);
  assert.equal(hasRed(original.output.danmakuFile,6),false);
  const changed=await f.enqueue();await f.run();
  const next=f.result(changed.id);
  assert.equal(Math.round(next.reusedVideoSeconds*60),f.frames-480,'the gift spans both first blocks, and the third stays valid');
  assert.equal(next.renderedVideoSeconds,8);assert.equal(hasRed(next.output.danmakuFile,1),false);
  const hidden=await f.enqueue({giftsEnabled:false});await f.run();
  assert.equal(Math.round(f.result(hidden.id).reusedVideoSeconds*60),f.frames-480);
  assert.equal(hasRed(f.result(hidden.id).output.danmakuFile,1),false);
});

test('an oversized graph splits only inside the affected cache block with exact video boundaries',async t=>{
  const f=await fixture(t);
  const render=f.media.processExportVideo.bind(f.media);
  let count=0;
  f.media.processExportVideo=async(args,options)=>{
    if(args[args.indexOf('-frames:v')+1]==='240'&&count++===0)
      throw Object.assign(Error('dense block'),{code:'EXPORT_OVERLAY_EXPRESSION'});
    return render(args,options);
  };
  await f.prepare();
  const job=await f.enqueue();await f.run();
  const result=f.result(job.id);
  assert.equal(Math.round(result.reusedVideoSeconds*60),f.frames);assert.equal(result.cleanStreamCopy,true);
  const probe=JSON.parse(execFileSync(ffprobe,['-v','error','-show_entries','stream=codec_type,nb_frames,start_time,duration','-of','json',result.output.danmakuFile]));
  assert.equal(probe.streams.find(s=>s.codec_type==='video').nb_frames,String(f.frames));
  assert.ok(probe.streams.every(s=>Math.abs(Number(s.duration)-12)<.05));
  assert.ok(hasRed(result.output.danmakuFile,1.98)&&hasRed(result.output.danmakuFile,2.02));
});

test('an opted-in automatic pair only offers the checked final clean file during the real overlay render',async t=>{
  const f=await fixture(t,{duration:61,blockSeconds:60}),key='bilibili:123';
  const credentials={get:()=> 'SESSDATA=test; DedeUserID=123; bili_jct=mock',snapshot:()=>({platforms:{bilibili:{configured:true}}})};
  const recorder={anchors:[{key}],recordingForAnchor:()=>null};
  const events=[];
  const publisher={snapshot:()=>({configured:true,accountUid:'123'}),assertCategory:async()=>{},canPreupload:()=>true,
    preuploadClean:params=>events.push(params),submit:async input=>{input.beforeSend();events.push(input);return {taskId:'verified'};}};
  const auto=new AutoPost(f.store,credentials,f.media,recorder,()=>false,publisher);
  const settings={enabled:true,mode:'dual',overlapUpload:true,titleTemplate:'自动投稿对照',description:'',
    homepage:'',tags:['测试'],categoryId:'171',copyright:1,accountUid:'123'};
  await auto.settings(key,settings);
  auto.capture(f.session,key);
  await auto.tick();
  const rows=f.store.all('SELECT * FROM jobs ORDER BY rowid');
  assert.deepEqual(rows.map(j=>j.mode),['clean','danmaku']);
  const [clean,main]=rows;
  const actual=f.media.processExportVideo.bind(f.media);
  let checked=false;
  f.media.processExportVideo=async(args,options)=>{
    if(!checked){
      checked=true;await auto.tick();
      assert.equal(events.length,1);assert.equal(events[0].part.path,clean.file);
      assert.ok(events[0].authorized());assert.ok(events[0].part.identity);
      assert.equal(f.result(clean.id).cleanStreamCopy,true);
      assert.equal(f.result(clean.id).performance.cacheRatio,null);
      assert.equal(f.store.get('SELECT status FROM jobs WHERE id=?',main.id).status,'running');
      assert.equal(videoHash(clean.file),videoHash(f.file));
    }
    return actual(args,options);
  };
  await f.run();assert.ok(checked);f.result(main.id);
  await auto.tick();
  assert.equal(events.length,2);
  assert.deepEqual(events[1].parts.map(p=>p.path),[main.file,clean.file]);
  assert.equal(events[1].preuploadId,main.id);
  assert.ok(auto.isUploadingExport(clean.id)&&auto.isUploadingExport(main.id));
  assert.equal(events[0].authorized(),false);
  await auto.close();
});

test('export logs report elapsed time and concurrent worker cost separately without including user text',()=>{
  const job={id:'sample',autoPost:'one',mode:'dual',encoder:'h264_nvenc',gifts:[{name:'secret gift'}],cleanStreamCopy:true,audioStreamCopy:true,
    output:{file:'/private/my-raw-video.mp4'},excluded:['private'],messageEdits:{hello:'user text'}};
  const operation={started:100,controller:new AbortController(),duration:100,peak:2,output:{reused:40,rendered:60},stages:{
    render:{workMs:15000,waitMs:100,count:2},mux:{workMs:125,waitMs:0,count:1}}};
  const {metrics,summary}=exportMetrics(job,operation,10100);
  assert.equal(metrics.speed,10);assert.equal(metrics.peakWorkers,2);assert.equal(metrics.cacheRatio,.4);
  assert.match(summary,/用时 10000 ms/);assert.match(summary,/渲染 15000 ms/);assert.match(summary,/h264_nvenc/);
  assert.doesNotMatch(summary,/secret|private|user text/);
});

test('dense icon strips match independent overlays on every decoded frame, including nonzero timeline offsets',async t=>{
  const dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-strip-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const style={...DEFAULT_GIFT_STYLE,giftHeight:32};
  ff('-f','lavfi','-i','testsrc=size=96x96:rate=3,format=rgba,colorchannelmixer=aa=0.8','-frames:v','18','-c:v','png','-start_number','0',path.join(dir,'icon-%d.png'));
  const icons={};
  for(let i=0;i<18;i++)icons['icon'+i]=(await fs.readFile(path.join(dir,'icon-'+i+'.png'))).toString('base64');
  const events=Array.from({length:64},(_,i)=>({id:'g'+i,time:59.431+i*.477,type:'gift',count:i+1,name:'风车',platform:'douyin',user:'用户',artworkKey:'icon'+(i%18)}));
  const from=60,to=78,n=320;
  const timeline=giftTimeline(events,n,n,style);
  const baseline=await giftArtwork(timeline,icons,n,n,style,dir,{from,to});
  assert.ok(!baseline.includes('hstack'));
  for(const rate of [30,60]){
    const dense=await giftArtwork(timeline,icons,n,n,style,dir,{from,to,fps:rate});
    assert.match(dense,/hstack=/);
    assert.equal(dense.match(/movie=/g).length,18);
    const hashes=async graph=>{
      await fs.writeFile(path.join(dir,'graph.txt'),'settb=expr=1/'+rate+',setpts=N+'+from*rate+','+graph+',setpts=PTS-STARTPTS');
      return execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color=c=black:size='+n+'x'+n+':rate='+rate+':duration='+(to-from),
        '-an','-filter_threads','2','-/filter:v','graph.txt','-f','framemd5','pipe:1'],{cwd:dir,encoding:'utf8',maxBuffer:4*1024**2})
        .split('\n').filter(s=>s&&!s.startsWith('#')).map(s=>s.split(',').at(-1));
    };
    const decoded=await hashes(dense);
    assert.equal(decoded.length,rate*(to-from));assert.deepEqual(decoded,await hashes(baseline));
    assert.ok(new Set(decoded).size>20,'the strip actually displays moving images');
  }
  const odd=giftTimeline(events,360,360,style);
  assert.doesNotMatch(await giftArtwork(odd,icons,360,360,style,dir,{from,to,fps:60}),/hstack/);
});

test('offline growing FLV keeps writing while a real hardware encoder caches its first minute with gifts',{timeout:90000},async t=>{
  const dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-real-live-block-'));
  const file=path.join(dir,'capture.flv'),complete=path.join(dir,'test.flv');
  const store=new Store(path.join(dir,'data')),ingest=new Ingestor(store);
  store.linkmic=new LinkmicIndex(store,{ffmpeg});
  const media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'auto'});
  let recording=true;
  media.isRecording=()=>recording;
  t.after(async()=>{
    media.close();await media.waitForSaves();await media.renderCache.close();
    ingest.stop();await store.linkmic.close();store.close();
    await fs.rm(dir,{recursive:true,force:true});
  });
  if(!await media.liveHardwareAvailable()){t.skip('requires a real VideoToolbox, NVENC, QSV or AMF session');return;}
  ff('-f','lavfi','-i','color=c=0x101820:size=320x180:rate=30','-f','lavfi','-i','sine=frequency=481:sample_rate=48000',
    '-t','222','-c:v','libx264','-preset','ultrafast','-g','30','-bf','0','-pix_fmt','yuv420p','-c:a','aac','-f','flv','-y',complete);
  const bytes=await fs.readFile(complete),cut=Math.floor(bytes.length*.78);
  await fs.writeFile(file,bytes.subarray(0,cut));
  const session=store.createSession({room:123,status:'recording',title:'isolated live encoding'});
  const source=store.addSource(session.id,file,0,session.created,false);
  await fs.writeFile(source.xml,'<i><d p="8.2,1,25,16777215,0,0,0,0">测试弹幕</d>');
  store.setting('gift-style',{...DEFAULT_GIFT_STYLE,export:true});
  saveGift(store,giftFromXml('gift',{ts:8.4,user:'同学',platform:'douyin',giftname:'风车',giftcount:2},source,1));
  const advance=async()=>{await ingest.tick();await store.linkmic.tick(store.sources(session.id));};
  for(let i=0;i<6;i++)await advance();
  const before=store.session(session.id).duration;
  assert.ok(before>151&&before<205,String(before));
  let appended=false;
  const processVideo=media.processExportVideo.bind(media);
  media.processExportVideo=async(args,options)=>{
    if(appended)return processVideo(args,options);
    appended=true;
    await Promise.all([processVideo(args,options),(async()=>{
      await fs.appendFile(file,bytes.subarray(cut));
      await fs.appendFile(source.xml,'<d p="177.2,1,25,16777215,0,0,0,0">后续弹幕</d></i>');
      await advance();
    })()]);
  };
  const prepared=await media.prepareNext(session.id,{live:{tailSeconds:90}});
  assert.equal(prepared.preparedSeconds,60,JSON.stringify(prepared));
  assert.equal(prepared.done,false);assert.equal(appended,true);
  assert.ok(store.session(session.id).duration>before+20);
  store.run('UPDATE sources SET closed=1 WHERE id=?',source.id);
  store.run("UPDATE sessions SET status='finishing' WHERE id=?",session.id);
  recording=false;
  for(let n=0;n<20&&store.sources(session.id)[0].closed!==2;n++)await advance();
  store.run("UPDATE sessions SET status='finished' WHERE id=?",session.id);
  const run=media.work.bind(media);media.work=()=>{};
  const job=await media.enqueue(session.id,{mode:'dual',scope:'full',exportDirectory:path.join(dir,'out')},{autoPost:session.id});
  await run();
  const row=store.get('SELECT * FROM jobs WHERE id=?',job.id);assert.equal(row.status,'done',row.error);
  const exported=JSON.parse(row.data);
  assert.equal(exported.reusedVideoSeconds,60);
  assert.equal(exported.cleanStreamCopy,true);
  assert.equal(exported.gifts.length,1);
  assert.equal(videoHash(row.file),videoHash(complete));
  assert.ok((await fs.readFile(file)).equals(bytes));
  assert.equal(store.get('SELECT COUNT(*) n FROM danmaku WHERE session=?',session.id).n,2);
});

test('paced software writes only finished blocks, aborts its next child and keeps the MP4 clock at the join',{timeout:90000},async t=>{
  const dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-live-software-'));
  const file=path.join(dir,'capture.flv'),store=new Store(path.join(dir,'data')),ingest=new Ingestor(store);
  const media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});
  let recording=true;media.isRecording=()=>recording;
  store.linkmic=new LinkmicIndex(store,{ffmpeg});
  t.after(async()=>{
    media.close();await media.waitForSaves();await media.renderCache.close();
    ingest.stop();await store.linkmic.close();store.close();
    await fs.rm(dir,{recursive:true,force:true});
  });
  assert.equal(await media.liveEncoderMode(),'software');
  ff('-f','lavfi','-i','color=c=0x101820:size=320x180:rate=30','-f','lavfi','-i','sine=frequency=481:sample_rate=48000',
    '-t','126','-c:v','libx264','-preset','ultrafast','-g','30','-bf','0','-pix_fmt','yuv420p','-c:a','aac','-f','flv','-y',file);
  const session=store.createSession({room:123,status:'recording'}),id=session.id;
  const source=store.addSource(id,file,0,session.created,false);
  await fs.writeFile(source.xml,'<i><d p="11.4,1,25,16777215,0,0,0,0">跨片段画面</d>');
  // A solid icon is an unambiguous boundary marker regardless of the
  // installed CJK fonts, subpixel antialiasing or comment color policy.
  const icon='https://i0.hdslb.com/bfs/live/cached-red.png';
  const red=ff('-f','lavfi','-i','color=c=red:size=96x96','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1');
  store.run('INSERT INTO gift_icons VALUES(?,?,?)',giftIconKey(icon),red,Date.now());
  store.giftIcons=new GiftIcons(store,{ffmpeg,request:()=>assert.fail('no network access')});
  store.setting('gift-style',{...DEFAULT_GIFT_STYLE,export:true});
  saveGift(store,giftFromXml('gift',{ts:11.5,user:'同学',platform:'douyin',giftname:'风车',giftcount:2,icon},source,1));
  for(let n=0;n<6;n++)await ingest.tick();
  const live={tailSeconds:90,pace:{mode:'software',readRate:1.5,maxPixels:1280*720}};
  const start=performance.now();
  const progress=[];
  const first=await media.prepareNext(id,{live,onLiveFrames:(frames,total)=>progress.push([frames,total])});
  assert.equal(first.performance.stages.render.count,1);
  assert.equal(first.completedSeconds,12);assert.ok(first.pendingSeconds>=12);
  assert.equal(first.preparedSeconds,12);assert.deepEqual(progress.at(-1),[720,720]);
  assert.ok(performance.now()-start>=6000,'the input limit must actually pace the encoder');
  const controller=new AbortController(),run=media.processExportVideo.bind(media);
  let started=false;
  media.processExportVideo=async(args,options)=>{
    try{
      if(args.includes('-readrate')){
        assert.equal(args[args.indexOf('-threads')+1],'1');
        assert.equal(args[args.indexOf('-readrate')+1],'1.75');
        assert.equal(args[args.indexOf('-stats_period')+1],'0.1');
        const op=run(args,options);
        started=true;setTimeout(()=>controller.abort(),400);
        return await op;
      }
      return await run(args,options);
    }finally{media.processExportVideo=run;}
  };
  const faster={...live,catchUp:true,pace:{...live.pace,readRate:1.75}};
  await assert.rejects(media.prepareNext(id,{live:faster,signal:controller.signal,onLiveFrames:()=>{}}),error=>error.name==='AbortError'||error.code==='PREP_CANCELLED');
  assert.equal(started,true);assert.equal(media.children.size,0);assert.equal(media.renderCache.building.size,0);
  assert.equal(media.renderCache.pending.size,0);assert.equal(media.renderCache.entries.size,1);
  await fs.appendFile(source.xml,'</i>');store.run('UPDATE sources SET closed=1 WHERE id=?',source.id);
  store.run("UPDATE sessions SET status='finishing' WHERE id=?",id);recording=false;
  for(let n=0;n<20&&store.sources(id)[0].closed!==2;n++)await ingest.tick();
  await store.linkmic.ensure(id);
  store.run("UPDATE sessions SET status='finished' WHERE id=?",id);
  const work=media.work.bind(media);media.work=()=>{};
  const job=await media.enqueue(id,{mode:'dual',scope:'full',exportDirectory:path.join(dir,'out')});
  await work();
  const row=store.get('SELECT * FROM jobs WHERE id=?',job.id);assert.equal(row.status,'done',row.error);
  const data=JSON.parse(row.data);
  assert.equal(data.reusedVideoSeconds,12);assert.equal(data.gifts.length,1);assert.equal(videoHash(row.file),videoHash(file));
  const baked=data.output.danmakuFile;
  // AVC packets arrive in decode order. Check both clocks and then ask
  // the decoder to emit the actual pictures in presentation order.
  const timeline=kind=>execFileSync(ffprobe,['-v','error','-select_streams','v:0','-show_entries',kind,'-of','csv=p=0',baked],
    {encoding:'utf8',windowsHide:true}).trim().split('\n').filter(Boolean).map(row=>row.split(',').map(Number));
  const packets=timeline('packet=pts_time,dts_time'),frames=timeline('frame=pts_time');
  assert.ok(Math.abs(packets.length-126*60)<=1);
  assert.ok(packets.every(([,dts],i)=>Math.abs(dts-(i-1)/60)<.00001));
  assert.ok(packets.map(([pts])=>pts).sort((a,b)=>a-b).every((pts,i)=>Math.abs(pts-i/60)<.00001));
  assert.equal(frames.length,packets.length);
  assert.ok(frames.every(([pts],i)=>Math.abs(pts-i/60)<.00001));
  assert.equal(hasRed(baked,11),false);assert.equal(hasRed(row.file,12.15),false);
  assert.equal(hasRed(baked,11.95),true);assert.equal(hasRed(baked,12.15),true);
});
