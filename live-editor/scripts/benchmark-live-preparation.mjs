#!/usr/bin/env node
// No recorder login or network. Windows profiles simulate admission only.
// The actual FLV writes, index, FFmpeg processes, cache and MP4 are local.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import fs from 'node:fs/promises';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {fileURLToPath,pathToFileURL} from 'node:url';
import os from 'node:os';
import path from 'node:path';

const {values}=parseArgs({options:{
  implementation:{type:'string',default:fileURLToPath(new URL('..',import.meta.url))},
  seconds:{type:'string',default:'300'},device:{type:'string',default:'host'},size:{type:'string',default:'720x1280'},
  software:{type:'boolean'},sampleWindow:{type:'boolean'},tracePolicy:{type:'boolean'},openingStalls:{type:'boolean'},
  cold:{type:'boolean'},fixed:{type:'boolean'},fastWrite:{type:'boolean'},expectReuse:{type:'boolean'},manual:{type:'boolean'},gifts:{type:'boolean'},
  foregroundAt:{type:'string',default:'0'},foregroundFor:{type:'string',default:'0'},
  encoderStats:{type:'boolean'},prime:{type:'string',default:'0'},initial:{type:'string',default:'0'},icons:{type:'string',default:'6'},loop:{type:'string',default:'10'}
}});
const root=path.resolve(values.implementation),seconds=Number(values.seconds),device=values.device,size=values.size,initial=Number(values.initial);
const icons=Number(values.icons),loop=Number(values.loop),prime=Number(values.prime);
assert.ok(Number.isInteger(icons)&&icons>=1&&icons<=24&&Number.isInteger(loop)&&loop>=1&&loop<=60);
assert.ok(['host','win4','win8'].includes(device));
assert.ok(!values.sampleWindow||device!=='host','host sampling already follows the native clock');
assert.ok(Number.isInteger(seconds)&&seconds>=180&&seconds<=3600);
// --prime is an isolated equal-coverage comparison, never a real-time run.
// The last indexed frame precedes the nominal duration by one frame.
assert.ok(Number.isInteger(prime)&&prime>=0&&prime<seconds-90,'leave a full 90 s tail after the primed blocks');
if(prime)assert.ok(values.fastWrite&&!values.cold&&!values.fixed&&device!=='host'&&prime%(device==='win4'?12:30)===0);
assert.ok(Number.isInteger(initial)&&initial>=0&&initial<seconds);
const foregroundAt=Number(values.foregroundAt),foregroundFor=Number(values.foregroundFor);
assert.ok(Number.isInteger(foregroundAt)&&Number.isInteger(foregroundFor)&&foregroundFor>=0&&foregroundAt>=0&&foregroundAt+foregroundFor<=seconds);
assert.ok(!foregroundFor||!values.fastWrite&&foregroundAt>=initial);
if(values.openingStalls)assert.ok(device!=='host'&&!initial&&!prime&&!foregroundFor&&!values.fixed&&
  !values.cold&&!values.fastWrite&&seconds>=690,'opening stalls require a dedicated, real-time software run');
assert.ok(/^\d{3,4}x\d{3,4}$/.test(size)&&size.split('x').every(n=>Number(n)>=128&&Number(n)<=1920&&Number(n)%2===0));
const load=key=>import(pathToFileURL(path.join(root,'server',key+'.js')));
const [{Store},{Ingestor},{Media},{LinkmicIndex},{LiveRecordingHealth},{LivePreparationPolicy},{liveSystemResources,cpuTotals},
  {BackgroundPreparation},{softwareEncoder},{giftIconKey,GiftIcons}]=await Promise.all(['store','ingest','media','linkmic','live-recording-health',
    'live-preparation-policy','live-system-resources','background-preparation','export-encoding','gift-icons'].map(load));
const tool=name=>path.resolve(root,'../.tools/runtime/ffmpeg',name+(process.platform==='win32'?'.exe':''));
const ffmpeg=process.env.FFMPEG_PATH||tool('ffmpeg'),ffprobe=process.env.FFPROBE_PATH||tool('ffprobe');
const exec=(file,...args)=>execFileSync(file,['-v','error',...args],{windowsHide:true,maxBuffer:64*1024*1024}).toString();
const dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-live-benchmark-'));
const fixture=path.join(dir,'loop.mp4'),input=path.join(dir,'test.flv'),original=path.join(dir,'source.flv');
const consumer=path.join(dir,'exports'),log=data=>console.log(JSON.stringify(data));
const percentile=(samples,p)=>Math.round(100*[...samples].sort((a,b)=>a-b)[Math.floor((samples.length-1)*p)])/100;
const hash=async file=>{
  const dig=createHash('sha256');
  for await(const data of createReadStream(file))dig.update(data);
  return dig.digest('hex');
};
function streamHashes(name,{original=false,baked=false}={}){
  const data=exec(ffmpeg,'-xerror','-i',name,...(original?['-t',String(seconds)]:[]),
    '-map','0:v:0','-map','0:a:0','-c','copy','-bsf:v','h264_mp4toannexb'+(baked?',filter_units=remove_types=6':''),
    '-f','streamhash','-hash','sha256','pipe:1');
  const video=data.match(/^0,v,SHA256=([a-f0-9]{64})/m)?.[1],audio=data.match(/^1,a,SHA256=([a-f0-9]{64})/m)?.[1];
  assert.ok(video&&audio);
  return {video,audio};
}
let store,media,ingest,health,prep,fd,writer,monitor;
try{
  exec(ffmpeg,'-f','lavfi','-i','testsrc2=size='+size+':rate=30','-t',String(loop),'-an','-c:v','libx264',
    '-bf','0','-g','60','-preset','veryfast','-crf','23','-pix_fmt','yuv420p','-y',fixture);
  exec(ffmpeg,'-stream_loop','-1','-i',fixture,'-f','lavfi','-i','sine=frequency=481:sample_rate=48000',
    '-t',String(seconds),'-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','aac','-f','flv','-y',input);
  const sizeBytes=(await fs.stat(input)).size,cutpoints=[];
  // Split only on true packet boundaries. The last append includes the trailer.
  for(const row of exec(ffprobe,'-show_entries','packet=dts_time,pos','-of','csv=p=0',input).split('\n')){
    const [t,pos]=row.split(',').map(Number);
    if(!Number.isFinite(t)||!Number.isSafeInteger(pos))continue;
    while(cutpoints.length<=t*4)cutpoints.push(pos);
  }
  store=new Store(path.join(dir,'data'));store.projectRoot=dir;
  const simulated=device!=='host',cores=device==='win4'?4:8;
  media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:simulated||values.software?'software':'auto'});
  if(simulated)media.exportEncoder=Promise.resolve({...softwareEncoder(),threads:cores/2});
  const work=media.work.bind(media);media.work=()=>{};
  const urls=Array.from({length:values.gifts?icons:0},(_,i)=>'https://i0.hdslb.com/bfs/live/fixture-'+i+'.png');
  if(values.gifts){
    const {DEFAULT_GIFT_STYLE}=await import(pathToFileURL(path.join(root,'shared/gifts.js')));
    exec(ffmpeg,'-f','lavfi','-i','testsrc2=size=96x96:rate=4','-frames:v',String(urls.length),'-start_number','0','-c:v','png',path.join(dir,'gift-%d.png'));
    for(const [i,url] of urls.entries())store.run('INSERT INTO gift_icons VALUES(?,?,?)',giftIconKey(url),await fs.readFile(path.join(dir,'gift-'+i+'.png')),Date.now());
    store.giftIcons=new GiftIcons(store,{ffmpeg,request:()=>assert.fail('no network access in the benchmark')});
    store.setting('gift-style',{...DEFAULT_GIFT_STYLE,export:true,giftHeight:20});
  }
  const {id}=store.createSession({status:'recording',title:'本地合成录像'});
  const source=store.addSource(id,original,0,'2026-12-01T00:00:00Z',false);
  const room={roomId:'douyin:1',platform:'douyin',webRid:'1',recording:true};
  store.setting('douyin-session:'+id,{webRid:room.webRid});
  const progress=room.recordingProgress={bytes:0,mediaMs:0,writeLatencyMs:0,inFlightWriteSince:null,observedAt:Date.now()};
  ingest=new Ingestor(store);store.linkmic=new LinkmicIndex(store,{ffmpeg});
  fd=await fs.open(input,'r');writer=await fs.open(original,'wx');
  await fs.writeFile(source.xml,'<i>');
  media.isRecording=()=>room.recording;
  media.automaticLiveTargets=()=>!values.manual&&room.recording?[id]:[];
  const native=liveSystemResources();
  let latestResource;
  const sample=simulated?async()=>({supported:true,sampledAt:Date.now(),source:'windows-native',
    acPower:true,lowPowerMode:false,cores,totalMemoryBytes:(cores===4?8:16)*1024**3,
    availableMemoryBytes:(cores===4?4:8)*1024**3,cpuUsage:.15}):native;
  const resources=async()=>{
    // The platform sampler reuses CPU counters for 10 s. Reproduce that
    // cadence in a simulated run, without manufacturing host readings.
    if(simulated&&values.sampleWindow&&latestResource&&Date.now()-latestResource.sampledAt<10000)return latestResource;
    latestResource=await sample();
    return latestResource;
  };
  media.livePreparationResources=resources;
  // Optional reproducible yield to the foreground. Simulate admission only,
  // without opening a preview or adding a second encoder to the experiment.
  let startsDuringForeground=0;
  const foreground=()=>progress.mediaMs>=foregroundAt*1000&&progress.mediaMs<(foregroundAt+foregroundFor)*1000;
  health=new LiveRecordingHealth({store,media,recorder:{rooms:[room]},ingestor:ingest,
    platform:simulated?'win32':process.platform,resources,blocked:()=>foreground()||media.hasForegroundWork()});
  const policy=new LivePreparationPolicy({resources,adaptive:!values.fixed});
  const indexWrites=[],writerSamples=[],loopSamples=[],sensorSummary={};
  const mainPriority=os.getPriority(),traceOrigin=Date.now();
  let sampledAt=-Infinity;
  const evaluate=policy.evaluate.bind(policy);
  const stalls=values.openingStalls?[16,29,41]:[];
  policy.evaluate=async context=>{
    // Optional fault injection for this isolated test only. Make the
    // observed latencies worse, never suppress a genuine stop signal.
    let injected=false;
    if(stalls.length&&progress.mediaMs>=stalls[0]*1000){
      assert.ok(progress.mediaMs<90000&&!policy.active&&context.softwareAvailable&&context.recordingHealthy);
      log({type:'injected-opening-stall',time:progress.mediaMs/1000,target:stalls.shift()});
      context={...context,recordingWriteHealthy:false,writeLatencyMs:Math.max(525,context.writeLatencyMs),
        indexWriteLatencyMs:Math.max(717,context.indexWriteLatencyMs)};
      injected=true;
    }
    const result=await evaluate(context);
    if(values.tracePolicy){
      const now=Date.now(),age=stamp=>Number.isFinite(stamp)?Math.round(now-stamp):null;
      log({type:'policy',time:progress.mediaMs/1000,wallMs:now-traceOrigin,writerAge:age(context.writerCheckedAt),
        sourceReady:context.sourceReady,software:context.softwareAvailable,hardware:context.hardwareAvailable,injected,
        reason:result.reason,active:!!policy.active,urgent:result.urgent,
        write:context.writeLatencyMs,index:context.indexWriteLatencyMs,lag:context.ingestLagMs,loop:context.loopDelayMs,
        writer:context.recordingState,writeOK:context.recordingWriteHealthy,age:age(context.writerAdvancedAt),indexed:context.sourceSeconds,
        foreground:context.foreground,cpu:latestResource?.cpuUsage,cpuAge:age(latestResource?.sampledAt),
        budget:result.budgetMs,disabledBy:result.disabledBy});
    }
    if(Number.isFinite(context.writeLatencyMs))writerSamples.push(context.writeLatencyMs);
    if(Number.isFinite(context.loopDelayMs))loopSamples.push(context.loopDelayMs);
    if(result.allowed||progress.mediaMs-sampledAt>=30000){
      sampledAt=progress.mediaMs;
      const r=latestResource;
      Object.assign(sensorSummary,{cpu:r?.cpuUsage,thermal:r?.thermal,
        freeGiB:Math.round(r?.availableMemoryBytes*100/1024**3)/100,loop:context.loopDelayMs,
        index:context.indexWriteLatencyMs,write:context.writeLatencyMs,budget:result.budgetMs});
    }
    if(result.urgent||['recording-write-pressure','index-pressure','encoder-changed'].includes(result.reason))
      log({type:'yield',time:progress.mediaMs/1000,reason:result.reason,loop:context.loopDelayMs,write:context.writeLatencyMs,index:context.indexWriteLatencyMs,backlog:context.ingestLagMs,foreground:context.foreground});
    return result;
  };
  prep=new BackgroundPreparation(store,media,{busyReason:()=>room.recording?'recording':'',
    liveOptions:{enabled:!values.cold&&!prime,context:()=>health.context(),policy}});
  if(values.manual&&!values.cold&&!prime)await prep.setLiveFullWhenEmpty(true);
  media.preparation=prep;store.preparation=prep;store.renderCache=media.renderCache;
  const run=media.prepareNext.bind(media),attempts=[],reasons={},latency=[],lag=[],writes=[];
  media.prepareNext=async(id,options)=>{
    if(foreground())startsDuringForeground++;
    const row={at:progress.mediaMs/1000,pace:options.live?.pace,catchUp:!!options.live?.catchUp,
      shortened:!!policy.active?.shortened,startupTrial:!!policy.active?.startupTrial,...sensorSummary};
    attempts.push(row);
    if(values.encoderStats&&options.live&&options.onLiveFrames){
      const report=options.onLiveFrames;
      options={...options,onLiveFrames:(frames,total)=>{
        report(frames,total);
        row.progress={frames,total,at:progress.mediaMs/1000};
      }};
    }
    try{
      const res=await run(id,options);Object.assign(row,{prepared:res.preparedSeconds,pending:res.pendingSeconds,
        rendered:res.performance.stages?.render?.count?res.completedSeconds:0,elapsedMs:res.performance.elapsedMs,waiting:res.waiting});
      return res;
    }catch(error){row.error=error.message;throw error;}
    finally{row.finishedAt=progress.mediaMs/1000;log({type:'attempt',...row});}
  };
  let msg=0,peak=0,previous='',gifts=0;
  const spawn=media.spawnTracked.bind(media);
  const encoderSamples=[];
  media.spawnTracked=(command,args,...options)=>{
    if(room.recording)peak=Math.max(peak,media.children.size+1);
    if(!values.encoderStats||command!==ffmpeg||!args.includes('libx264'))return spawn(command,args,...options);
    const flags=[...args],level=flags.indexOf('-loglevel'),live=room.recording;
    if(level>=0)flags[level+1]='info';
    const child=spawn(command,['-benchmark',...flags],...options);
    let output='';
    child.stderr.on('data',chunk=>{output=(output+chunk.toString()).slice(-4096);});
    child.once('close',()=>{
      const m=output.match(/bench:\s+utime=([\d.]+)s stime=([\d.]+)s rtime=([\d.]+)s/);
      if(!m)return;
      // The bundled FFmpeg 8/9 prints getrusage's native ru_maxrss as
      // KiB even on Darwin, where that field is already measured in bytes.
      const rss=Number(output.match(/maxrss=(\d+)/)?.[1]);
      encoderSamples.push({live,frames:Number(args[args.indexOf('-frames:v')+1]),
        cpuMs:Math.round(1000*(Number(m[1])+Number(m[2]))),elapsedMs:Math.round(1000*Number(m[3])),
        peakBytes:Number.isFinite(rss)?rss*(process.platform==='darwin'?1:1024):null});
    });
    return child;
  };
  const buffer=Buffer.alloc(256*1024);
  // Keep the old, conservative end-to-end signal for admission. Report
  // fixture reads, FLV writes and chat appends separately for attribution.
  const phases={readMs:[],flvMs:[],chatMs:[],hostCpu:[]};
  const append=async time=>{
    const end=time>=seconds?sizeBytes:cutpoints[Math.round(time*4)]??sizeBytes;
    const now=performance.now();
    let readMs=0,flvMs=0;
    progress.inFlightWriteSince=Date.now();
    while(progress.bytes<end){
      const beforeRead=performance.now();
      const {bytesRead}=await fd.read(buffer,0,Math.min(buffer.length,end-progress.bytes),progress.bytes);
      const beforeWrite=performance.now();readMs+=beforeWrite-beforeRead;
      assert.ok(bytesRead>0);await writer.writeFile(buffer.subarray(0,bytesRead));progress.bytes+=bytesRead;
      flvMs+=performance.now()-beforeWrite;
    }
    let xml='';
    while(msg<time*3){
      xml+='<d p="'+(msg/3+.1)+',1,25,16777215,0,0,0,0">保持滚动弹幕与画面 '+msg+'</d>';msg++;
    }
    while(values.gifts&&gifts*.83+.25<time){
      const n=gifts++;
      xml+='<gift ts="'+(n*.83+.25)+'" platform="douyin" user="观众'+n%9+'" giftname="礼物'+n%icons+
        '" giftcount="'+(n+1)+'" total_price="198" icon="'+urls[n%urls.length]+'"/>';
    }
    if(time>=seconds)xml+='</i>';
    const beforeChat=performance.now();
    if(xml)await fs.appendFile(source.xml,xml);
    const done=performance.now();
    progress.writeLatencyMs=done-now;progress.mediaMs=time*1000;
    progress.inFlightWriteSince=null;progress.observedAt=Date.now();
    if(values.tracePolicy&&time>initial){
      const chatMs=done-beforeChat;
      phases.readMs.push(readMs);phases.flvMs.push(flvMs);if(xml)phases.chatMs.push(chatMs);
      if(progress.writeLatencyMs>150)log({type:'slow-write',time,readMs,flvMs,chatMs,total:progress.writeLatencyMs});
    }
  };
  if(initial){
    await append(initial);
    for(let n=0;n<1000&&store.sources(id)[0].duration<initial-1.1;n++)await ingest.tick();
  }
  ingest.start();prep.start();
  monitor=monitorEventLoopDelay({resolution:20});monitor.enable();
  // A sleeping laptop cannot receive live packets. Rebase the replay clock
  // instead of appending the missing minutes at disk speed on resume.
  const begin=performance.now(),suspensions=[];
  let suspendedMs=0,previousCpu=values.tracePolicy?cpuTotals():null;
  log({type:'start',seconds,device,size,initial,loop,prime,mainPriority,foregroundAt,foregroundFor,
    sampleWindow:!!values.sampleWindow,software:!!values.software,openingStalls:!!values.openingStalls,icons:urls.length,fixed:!!values.fixed,
    cold:!!values.cold,manual:!!values.manual,fastWrite:!!values.fastWrite});
  for(let q=initial*4+1;q<=seconds*4;q++){
    const time=q/4,deadline=begin+(time-initial)*1000+suspendedMs;
    if(!values.fastWrite)await delay(Math.max(0,deadline-performance.now()));
    const late=Math.max(0,performance.now()-deadline);
    latency.push(late);
    if(!values.fastWrite&&late>2000){
      suspendedMs+=late;
      const event={type:'replay-gap',time,delayMs:Math.round(late)};
      suspensions.push(event);log(event);
    }
    await append(time);writes.push(progress.writeLatencyMs);
    if(previousCpu&&!values.fastWrite&&(time-initial)%10===0){
      // Observe the real host separately from simulated admission counters.
      const cpu=cpuTotals(),delta=cpu.total-previousCpu.total;
      if(delta>0)phases.hostCpu.push(1-(cpu.idle-previousCpu.idle)/delta);
      previousCpu=cpu;
    }
    peak=Math.max(peak,media.children.size);
    if(q%4===0){
      if(values.fastWrite)await ingest.tick();
      const {duration,error}=store.sources(id)[0];assert.ok(!error,error);
      lag.push(Math.round((time-duration)*1000));
      // Sample on the same media clock even when live preparation is off.
      const index=ingest.healthSnapshot(source.id);
      if(Number.isFinite(index?.writeLatencyMs))indexWrites.push(Math.max(index.writeLatencyMs,
        Number.isFinite(index.inFlightWriteSince)?Date.now()-index.inFlightWriteSince:0));
      const state=prep.snapshot(),reason=state.live.active?'active':state.live.reason;
      reasons[reason]=(reasons[reason]||0)+1;
      if(reason!==previous||time%60===0)log({type:'recording',time,reason,lag:lag.at(-1),...(time%60===0?sensorSummary:{}),ready:state.items[0]?.preparedSeconds,error:state.items[0]?.error||prep.lastError});
      previous=reason;
    }
  }
  // Hold the input open. Build the same number of real sealed 12/30s
  // blocks in both implementations before timing the stop/export phase.
  let primed=0;
  if(prime){
    const pace={mode:'software',readRate:cores===4?1.5:2.5,maxPixels:cores===4?1280*720:1920*1080};
    while(primed<prime){
      const step=await media.prepareNext(id,{live:{tailSeconds:90,pace}});
      assert.ok(step.preparedSeconds>primed&&step.preparedSeconds<=prime,JSON.stringify(step));
      primed=step.preparedSeconds;
    }
  }
  const stop=performance.now(),postGaps=[];
  let previousTick=stop;
  const postMonitor=setInterval(()=>{
    const now=performance.now(),gap=now-previousTick;previousTick=now;
    if(gap>3000){postGaps.push(Math.round(gap));log({type:'post-stop-gap',gapMs:Math.round(gap)});}
  },1000);
  postMonitor.unref();
  monitor.disable();room.recording=false;
  const prepared=primed||prep.status(id)?.preparedSeconds||0;
  const last=attempts.at(-1),atStop=last&&last.finishedAt===undefined?last.progress:null;
  store.run("UPDATE sessions SET status='finishing' WHERE id=?",id);
  store.run('UPDATE sources SET closed=1 WHERE id=?',source.id);
  await writer.close();writer=null;await fd.close();fd=null;
  await prep.tick();await prep.close();health.close();
  const settledMs=Math.round(performance.now()-stop);
  for(let n=0;n<2000&&store.sources(id)[0].closed!==2;n++){if(ingest.busy)await delay(5);else await ingest.tick();}
  await store.linkmic.ensure(id);
  const current=store.sources(id)[0];
  assert.equal(current.closed,2,current.error);
  store.run("UPDATE sessions SET status='finished' WHERE id=?",id);
  media.preparation=null;store.preparation=null;
  const exportStart=performance.now();
  const job=await media.enqueue(id,{scope:'full',mode:'dual',exportDirectory:consumer},values.manual?{}:{autoPost:id});
  await work();
  const done=performance.now(),result=store.get('SELECT * FROM jobs WHERE id=?',job.id);
  clearInterval(postMonitor);
  if(done-previousTick>3000)postGaps.push(Math.round(done-previousTick));
  assert.equal(result.status,'done',result.error);
  const data=JSON.parse(result.data);
  const sampled=(samples,p)=>samples.length?percentile(samples,p):null;
  if(values.encoderStats)log({type:'encoder-samples',samples:encoderSamples});
  const summary={type:'live',seconds,device,prime,atStop,settledMs,mainPriority,foregroundAt,foregroundFor,startsDuringForeground,
    fixed:!!values.fixed,host:process.platform,manual:!!values.manual,size,initial,loop,cold:!!values.cold,
    gifts:data.gifts?.length||0,workers:data.foregroundRenderWorkers,icons:Object.keys(data.giftIcons||{}).length,
    software:!!values.software,sampleWindow:!!values.sampleWindow,openingStalls:!!values.openingStalls,
    fastWrite:!!values.fastWrite,recordingMs:Math.round(stop-begin),prepared,encoder:data.encoder,cacheReused:data.reusedVideoSeconds||0,
    renderedSeconds:data.renderedVideoSeconds??seconds,postStopMs:Math.round(done-stop),exportMs:Math.round(done-exportStart),
    postGaps,delayedTimers:data.performance?.delayedTimers||0,combinedMux:!!data.performance?.combinedMux,
    combinedFallback:!!data.performance?.combinedFallback,preparationFallback:!!data.preparationFallback,
    suspendedMs:Math.round(suspendedMs),suspensions,activeWriteMs:Math.round(stop-begin-suspendedMs),
    catchUpSeconds:attempts.reduce((sum,r)=>sum+(r.catchUp?r.rendered||0:0),0),
    shorterRestSeconds:attempts.reduce((sum,r)=>sum+(r.shortened?r.rendered||0:0),0),
    phases:values.tracePolicy?Object.fromEntries(Object.entries(phases).map(([k,v])=>
      [k,{count:v.length,median:sampled(v,.5),p99:sampled(v,.99),max:sampled(v,1)}])):undefined,
    scheduleP95:percentile(latency,.95),scheduleP99:percentile(latency,.99),writeP95:percentile(writes,.95),
    writeP99:percentile(writes,.99),writeMax:percentile(writes,1),lagP95:percentile(lag,.95),lagP99:percentile(lag,.99),
    lagMax:percentile(lag,1),indexP95:sampled(indexWrites,.95),indexP99:sampled(indexWrites,.99),
    indexMax:sampled(indexWrites,1),observedWriteMax:sampled(writerSamples,1),loopMax:sampled(loopSamples,1),
    eventP99:Math.round(monitor.percentile(99)/1e4)/100,eventMax:Math.round(monitor.max/1e4)/100,peak,reasons,attempts,
    bytes:progress.bytes,cleanBytes:(await fs.stat(result.file)).size,overlayBytes:(await fs.stat(data.output.danmakuFile)).size,
    messages:store.get('SELECT count(*) n FROM danmaku WHERE session=?',id).n};
  log(summary);assert.equal(summary.messages,seconds*3);assert.equal(progress.bytes,sizeBytes);
  assert.equal(startsDuringForeground,0);assert.equal(summary.gifts,gifts);assert.equal(summary.icons,urls.length);
  if(!values.fastWrite)assert.ok(summary.activeWriteMs>=(seconds-initial)*1000-5);
  const validAttempts=attempts.filter(a=>a.rendered>0);
  for(const a of validAttempts){
    assert.ok(a.prepared<=a.at-90+.1,'the safety tail was consumed');
    assert.ok(a.pending>=0&&a.pending+a.prepared<=a.at-90+.1,'unsealed backlog');
  }
  if(values.fixed)assert.equal(summary.catchUpSeconds,0);
  if(values.software)assert.equal(data.encoder,'libx264');
  assert.equal(stalls.length,0);
  const trials=attempts.filter(a=>a.startupTrial);
  if(values.openingStalls&&attempts.length){
    assert.equal(trials.length,1);
    assert.ok(attempts[0].at+summary.suspendedMs/1000>=640,'premature opening trial');
  }
  assert.ok(trials.length<=1&&(!trials.length||trials[0]===attempts[0]));
  if(trials.length){
    const [a]=trials;
    assert.ok(!a.catchUp&&a.budget===18000&&a.pace.mode==='software'&&[.75,1,2].includes(a.pace.readRate));
    assert.equal(summary.shorterRestSeconds,0);
  }
  for(const a of attempts.filter(a=>a.shortened||a.budget>24000||device==='win4'&&a.budget>20000)){
    assert.ok(a.shortened&&a.catchUp&&a.pace?.mode==='software');
    assert.ok(a.cpu<=.20&&a.freeGiB>=4&&a.write<=60&&a.index<=100&&a.loop<=65);
    assert.ok([22000,24000,26000,30000].includes(a.budget));
    if(simulated){
      assert.equal(a.pace.readRate,device==='win4'?1.25:3.25);
      assert.ok(device==='win4'?a.budget===22000:a.budget===26000||a.budget===30000);
    }
  }
  assert.equal(await hash(original),await hash(input));assert.ok(peak<=1);
  if(values.expectReuse){assert.ok(prepared>0,'expected at least one verified live block');assert.ok(summary.cacheReused>=prepared-.05);}
  if(prime)assert.equal(summary.cacheReused,prime);
  if(values.expectReuse||prime)assert.equal(summary.preparationFallback,false);
  const streams=streamHashes(input,{original:true});
  for(const [index,file] of [result.file,data.output.danmakuFile].entries()){
    const streamsOut=JSON.parse(exec(ffprobe,'-show_entries','stream=codec_type,width,height,nb_frames,r_frame_rate,duration,start_time,has_b_frames','-of','json',file)).streams;
    const v=streamsOut.find(s=>s.codec_type==='video'),a=streamsOut.find(s=>s.codec_type==='audio'),fps=index?60:30;
    assert.ok(v&&a&&Math.abs(v.duration-seconds)<.12&&Math.abs(a.duration-seconds)<.16);
    assert.equal(v.width+'x'+v.height,size);assert.equal(v.r_frame_rate,fps+'/1');assert.ok(Math.abs(Number(v.nb_frames)-seconds*fps)<=1);
    const content=streamHashes(file,{baked:index===1});assert.equal(content.audio,streams.audio);
    if(!index)assert.equal(content.video,streams.video);
    const videoPackets=exec(ffprobe,'-select_streams','v:0','-show_entries','packet=pts_time,dts_time','-of','csv=p=0',file).trim()
      .split('\n').filter(Boolean).map(row=>row.split(',').map(Number));
    const pts=videoPackets.map(([time])=>time).sort((a,b)=>a-b);
    assert.equal(pts.length,Number(v.nb_frames));
    assert.ok(pts.every((time,n)=>Math.abs(time-pts[0]-n/fps)<(index ? .0001 : .002)),'duplicate or missing frame across a join');
    if(index){
      assert.ok(Math.abs(pts[0])<.00001,'burned-in timeline must start at zero');
      assert.ok(videoPackets.every(([,dts],i)=>Math.abs(dts-(i-v.has_b_frames)/fps)<.00001),'decode clock changed across a join');
    }
    const audioPts=exec(ffprobe,'-select_streams','a:0','-show_entries','packet=pts_time','-of','csv=p=0',file).trim()
      .split('\n').filter(Boolean).map(row=>Number(row.split(',')[0]));
    assert.ok(audioPts.length>0&&Math.abs(audioPts[0]-pts[0])<.05);
    assert.ok(audioPts.every((t,i)=>Math.abs(t-audioPts[0]-i*1024/48000)<.002),'AAC packet gap or duplicate');
    const progress=exec(ffmpeg,'-xerror','-i',file,'-map','0:v','-map','0:a','-fps_mode','passthrough','-progress','pipe:1','-f','null','-');
    const decoded=Number([...progress.matchAll(/^frame=(\d+)$/gm)].at(-1)?.[1]);
    assert.equal(decoded,pts.length,'decoder did not return exactly one picture for every input video packet');
    log({type:'validated',index,frames:v.nb_frames,decoded,decodeLead:v.has_b_frames,audioPackets:audioPts.length,videoDuration:v.duration,audioDuration:a.duration,video:content.video,audio:content.audio});
  }
}finally{
  monitor?.disable();await writer?.close();await fd?.close();await prep?.close();health?.close();
  media?.close();await media?.waitForSaves();await media?.renderCache.close();ingest?.stop();await store?.linkmic?.close?.();store?.close();
  await fs.rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100});
}
