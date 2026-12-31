// Record identical, paced synthetic media through both desktop transports.
// Usage: node soak.mjs <fresh-output> <seconds> [--late-tail | loopback-only CLI]
// Never pass the installed application. See scripts/replay-bili-outage.mjs.
import assert from 'node:assert/strict';
import { execFileSync as run, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { frame, upgrade } from '../../live-editor/test/helpers/bili-replay-websocket.mjs';
import { loopbackCapture } from '../../live-editor/test/helpers/bili-capture-process.mjs';
import { Store } from '../../live-editor/server/store.js';
import { BilibiliPlatform } from '../../live-editor/server/bilibili-platform.js';
import { Ingestor } from '../../live-editor/server/ingest.js';
import { Media } from '../../live-editor/server/media.js';
import { LinkmicIndex } from '../../live-editor/server/linkmic.js';
import { BackgroundPreparation } from '../../live-editor/server/background-preparation.js';
import { LiveRecordingHealth } from '../../live-editor/server/live-recording-health.js';
import { liveSystemResources } from '../../live-editor/server/live-system-resources.js';
import { listenLocal } from '../../live-editor/server/local-endpoint.js';

const [target,duration,sourceArg,solo] = process.argv.slice(2);
const lateTail = sourceArg==='--late-tail';
const legacy = lateTail ? undefined : sourceArg;
assert(!solo || legacy && solo==='--legacy-only');
const seconds = Number(duration), id = 25034104;
assert(target && Number.isInteger(seconds) && seconds>=10 && seconds<=3600);
if (legacy) {
  const bytes = await fs.readFile(path.join(path.dirname(legacy),'BililiveRecorder.Core.dll'));
  assert(bytes.includes(Buffer.from('offline-fixture-loopback-only','utf16le')) &&
    !bytes.includes(Buffer.from('https://api.bilibili.com/x/web-interface/nav','utf16le')),'Only a loopback-only core is allowed');
}
await fs.mkdir(path.resolve(target));
const root = await fs.realpath(path.resolve(target));
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg', ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const exec = (tool,...args)=>run(tool,['-v','error',...args],{windowsHide:true,maxBuffer:64*1024*1024,encoding:'utf8'});
const report = data=>console.log(JSON.stringify(data));
const wait = async(test,timeout=25000)=>{
  const start = performance.now();
  while (!await test()) {
    if (performance.now()-start>timeout) throw Error('Timed out waiting for '+String(test).slice(0,180));
    await delay(50);
  }
};

async function reference() {
  const loop = path.join(root,'loop.mp4'), full = path.join(root,'reference.flv');
  exec(ffmpeg,'-f','lavfi','-i','testsrc2=size=1280x720:rate=30','-t','10','-an','-c:v','libx264',
    '-bf','0','-g','60','-sc_threshold','0','-preset','veryfast','-crf','23','-pix_fmt','yuv420p',loop);
  exec(ffmpeg,'-stream_loop','-1','-i',loop,'-f','lavfi','-i','sine=frequency=440:sample_rate=48000',
    '-t',String(seconds),'-map','0:v','-map','1:a','-c:v','copy','-c:a','aac','-f','flv',full);
  const cuts = [];
  for (const row of exec(ffprobe,'-show_entries','packet=dts_time,pos','-of','csv=p=0',full).split('\n')) {
    const [time,pos] = row.split(',').map(Number);
    if (Number.isFinite(time) && Number.isSafeInteger(pos)) while (cuts.length<=time*10) cuts.push(pos);
  }
  cuts[seconds*10] = (await fs.stat(full)).size;
  return {full,cuts};
}

function environment(kind) {
  const dir = path.join(root,kind);
  const store = new Store(dir);
  store.projectRoot = dir;
  const ingestor = new Ingestor(store);
  const media = new Media(store,{ffmpeg,ffprobe});
  store.linkmic = new LinkmicIndex(store,{ffmpeg});
  const sockets = new Set();
  const state = {kind,store,ingestor,media,dir,sockets,inputs:0,connections:0,peakKiB:0,reasons:{}};
  const server = state.server = createServer(async (req,res)=>{
    const url = new URL(req.url,'http://127.0.0.1');
    const send = data=>{res.writeHead(200,{'Content-Type':'application/json'}); res.end(JSON.stringify({code:0,data}));};
    if (url.pathname==='/internal/recorder-event' && url.searchParams.get('token')===state.platform.webhookSecret) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      await state.platform.event(JSON.parse(Buffer.concat(chunks)));
      return send({});
    }
    if (url.pathname.endsWith('/nav'))
      return send({wbi_img:{img_url:'/'+ 'a'.repeat(32)+'.png',sub_url:'/'+'b'.repeat(32)+'.png'}});
    if (url.pathname.endsWith('/getInfoByRoom')) {
      if (state.offline) state.ackOffline=true;
      return send({
        room_info:{room_id:id,uid:123,live_status:state.offline?0:1,live_start_time:1700000000,title:'soak',area_id:1,parent_area_id:1},
        anchor_info:{base_info:{uname:'fixture'}}});
    }
    if (url.pathname.endsWith('/getDanmuInfo'))
      return send({token:'mock',host_list:[{host:'127.0.0.1',ws_port:state.port,wss_port:0,port:0}]});
    if (url.pathname.endsWith('/getRoomPlayInfo')) return send({
      live_status:1,playurl_info:{playurl:{stream:[{protocol_name:'http_stream',format:[{format_name:'flv',
        codec:[{codec_name:'avc',base_url:'/video.flv',current_qn:10000,accept_qn:[10000],
          url_info:[{host:'http://127.0.0.1:'+state.port,extra:''}]}]}]}]}}});
    if (url.pathname==='/video.flv') {
      state.inputs++;
      res.writeHead(200,{'Content-Type':'video/x-flv'});
      res.flushHeaders();
      state.output=res;
      return;
    }
    res.writeHead(404).end();
  });
  server.on('upgrade',(req,socket)=>{
    sockets.add(socket);
    socket.on('close',()=>sockets.delete(socket));
    upgrade(req,socket,ws=>{ state.socket=ws; state.connections++; });
  });
  return state;
}

async function start(state) {
  const {kind,store,ingestor,media,dir,server} = state;
  const port = state.port = await listenLocal(server);
  const item = Value=>({HasValue:true,Value});
  const directory = path.join(dir,'originals');
  await fs.mkdir(directory,{recursive:true});
  await fs.writeFile(path.join(directory,'config.json'),JSON.stringify({
    version:3,global:{LiveApiHost:item('http://127.0.0.1:'+port),DanmakuTransport:item(2),
      RecordDanmaku:item(true),SaveStreamCover:item(false)},rooms:[{RoomId:item(id),AutoRecord:item(false)}],
  }),{flag:'wx'});
  const observe = child=>{ state.child=child; };
  const worker = kind==='caibo' ? loopbackCapture(port,observe) : (exe,args,options)=>{
    assert.equal(exe,legacy);
    const child = spawn(exe,args,{...options,env:{...options.env,BREC_EPHEMERAL_AUTH:'0'}});
    observe(child);
    return child;
  };
  const platform = state.platform = new BilibiliPlatform(store,{port:0,editorPort:port,executable:legacy,
    bilibiliEngine:kind,ffmpeg,lifecycle:{spawn:worker}});
  platform.observeRecordings(session=>{ state.session=session.id; });
  assert(await platform.start(),platform.error);
  const resources = liveSystemResources();
  const sample = await resources();
  state.resourceSource = sample.source ?? sample.reason;
  report({type:'resources',kind,source:state.resourceSource,cores:sample.cores,
    acPower:sample.acPower,lowPowerMode:sample.lowPowerMode});
  media.livePreparationResources=resources;
  media.isRecording=()=>!state.stopped;
  media.automaticLiveTargets=()=>state.stopped || !state.session ? [] : [state.session];
  const health = state.health = new LiveRecordingHealth({store,media,ingestor,
    recorder:{get rooms(){return platform.roomSnapshots;}}, resources,blocked:()=>media.hasForegroundWork()});
  const prep = state.prep = new BackgroundPreparation(store,media,{
    busyReason:()=>state.stopped?'':'recording',liveOptions:{enabled:true,context:()=>health.context()}});
  const evaluate = prep.livePolicy.evaluate.bind(prep.livePolicy);
  prep.livePolicy.evaluate = async context=>{
    const result = await evaluate(context);
    if (result.urgent && result.reason!==state.lastPressure || !context.recordingWriteHealthy && context.sourceSeconds>0 && !state.bad) {
      state.bad=!context.recordingWriteHealthy;
      state.lastPressure = result.reason;
      const {sourceSeconds,loopDelayMs,writeLatencyMs,indexWriteLatencyMs,recordingState,ingestLagMs} = context;
      report({type:'pressure',kind,reason:result.reason,sourceSeconds,loopDelayMs,writeLatencyMs,indexWriteLatencyMs,
        recordingState,ingestLagMs,disabledBy:result.disabledBy,at:new Date().toISOString()});
    }
    if (context.recordingWriteHealthy) state.bad=false;
    return result;
  };
  media.preparation=store.preparation=prep;
  store.renderCache=media.renderCache;
  ingestor.start();
  prep.start();
  await platform.startRoom(id,{enableAuto:true});
  await wait(()=>state.output && state.socket);
}

async function pump(states,{full,cuts}) {
  const file = await fs.open(full,'r');
  const start = performance.now();
  let at = 0, late = 0;
  try {
    for (let q=1;q<=seconds*10;q++) {
      const deadline = start+q*100;
      await delay(Math.max(0,deadline-performance.now()));
      const lag = Math.round(performance.now()-deadline);
      late = Math.max(late,lag);
      if (lag>250) report({type:'fixture-delay',time:q/10,ms:lag,at:new Date().toISOString()});
      const chunk = Buffer.alloc(cuts[q]-at);
      const {bytesRead} = await file.read(chunk,0,chunk.length,at);
      assert.equal(bytesRead,chunk.length);
      at += bytesRead;
      for (const state of states) {
        assert(!state.output.destroyed && !state.socket.destroyed,'unexpected disconnection');
        let ending;
        if (lateTail && q===seconds*10) {
          state.offline=true;
          ending=state.platform.api('room/'+id+'/probe-auto-recording',{});
          // Observe a rejection immediately, even while the server waits
          // for its acknowledgement. Always rethrow it when joined below.
          ending.catch(()=>{});
          await wait(()=>state.ackOffline,4000);
          await delay(95);
          assert(!state.output.destroyed,'Worker stopped before the tail');
          state.tailBytes=chunk.length;
          report({type:'confirmed-offline-before-tail',bytes:chunk.length});
        }
        if (!state.output.write(chunk)) await once(state.output,'drain',{signal:AbortSignal.timeout(3000)});
        if (ending) {
          state.output.end();
          assert.equal((await ending).checked,true);
          const room=(await state.platform.api('room'))[0];
          assert.equal(room.recording,false);
          assert.equal(room.streaming,false);
        }
        if (q>=35 && q%5===0 && q<seconds*10-10) {
          state.socket.write(frame(5,{cmd:'DANMU_MSG',info:[[0,1,25,16777215,Date.now(),0,0,'',0,1], 'msg-'+q,[123,'测试',0,0],[],[],[],[],0]}));
          state.sent = (state.sent||0)+1;
        }
        if (q%10===0) {
          const snapshot = state.prep.snapshot();
          const reason = snapshot.live.active?'active':snapshot.live.reason;
          state.reasons[reason] = (state.reasons[reason]||0)+1;
          if (q%600===0 || q===seconds*10)
            report({type:'capture',kind:state.kind,second:q/10,prepared:state.prep.status(state.session)?.preparedSeconds,
              reason,error:snapshot.items[0]?.error || state.prep.lastError});
          if (process.platform==='darwin' && q%50===0) {
            execFile('/bin/ps',['-o','rss=','-p',String(state.child.pid)],{timeout:3000},(error,output)=>{
              if (!error && Number(output)>0) state.peakKiB = Math.max(state.peakKiB,Number(output));
            });
          }
        }
      }
    }
  } finally { await file.close(); }
  return Math.round(late);
}

async function end(state) {
  const {platform,store,prep,session,media,health} = state;
  assert(session,'No live opening receipt');
  state.prepared = prep.status(session)?.preparedSeconds || 0;
  state.stopped=true;
  await platform.stopRoom(id);
  await prep.tick();
  await prep.close();
  health.close();
  await wait(()=>store.sources(session).length===1 && store.sources(session)[0].closed===2);
  await wait(()=>state.ingestor.xmlStates.get(store.sources(session)[0].id)?.complete);
  await store.linkmic.ensure(session);
  assert.equal(store.sources(session)[0].error,'');
  await platform.stopForExit(await platform.roomsForExit());
  platform.close();
  store.run("UPDATE sessions SET status='finished' WHERE id=?",session);
  media.preparation=store.preparation=null;
}

function streams(file) {
  return exec(ffmpeg,'-xerror','-i',file,'-map','0:v:0','-map','0:a:0','-c','copy',
    '-bsf:v','h264_mp4toannexb','-f','streamhash','-hash','sha256','pipe:1').trim();
}

async function check(state,reference,late) {
  const {store,kind,media,session} = state;
  const source = store.sources(session)[0];
  const start = performance.now();
  const job = await media.enqueue(session,{scope:'full',mode:'dual',exportDirectory:path.join(state.dir,'exports')});
  await wait(()=>['done','error','failed'].includes(store.get('SELECT status FROM jobs WHERE id=?',job.id).status),1800000);
  const elapsed = Math.round(performance.now()-start);
  const result = store.get('SELECT * FROM jobs WHERE id=?',job.id);
  assert.equal(result.status,'done',result.error);
  const data=JSON.parse(result.data);
  const raw = streams(source.path);
  const summary={kind,seconds,inputs:state.inputs,connections:state.connections,peakKiB:state.peakKiB,lateMs:late,
    resourceSource:state.resourceSource,lateTail,tailBytes:state.tailBytes,
    sent:state.sent,indexed:store.get('SELECT COUNT(*) AS n FROM danmaku WHERE session=?',session).n,
    rawBytes:(await fs.stat(source.path)).size,xmlBytes:(await fs.stat(source.xml)).size,
    prepared:state.prepared,reused:data.reusedVideoSeconds||0,exportMs:elapsed,encoder:data.encoder,
    originalHashMatch:raw===reference, cleanStreamCopy:data.cleanStreamCopy, route:data.performance?.route, reasons:state.reasons,
    decoderFrames:[],cleanBytes:(await fs.stat(result.file)).size,overlayBytes:(await fs.stat(data.output.danmakuFile)).size};
  for (const file of [source.path,result.file,data.output.danmakuFile]) {
    const progress=exec(ffmpeg,'-xerror','-i',file,'-map','0:v','-map','0:a','-fps_mode','passthrough','-progress','pipe:1','-f','null','-');
    summary.decoderFrames.push(Number([...progress.matchAll(/^frame=(\d+)$/gm)].at(-1)?.[1]));
  }
  await fs.writeFile(path.join(root,kind+'.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'});
  report(summary);
  assert.equal(summary.decoderFrames[0],seconds*30);
  assert.ok(Math.abs(summary.decoderFrames[1]-seconds*30)<=1);
  assert.ok(Math.abs(summary.decoderFrames[2]-seconds*60)<=1);
  assert.equal(summary.inputs,1);
  if (lateTail) assert.ok(state.ackOffline && state.tailBytes>0);
  assert.equal(summary.sent,summary.indexed);
  assert(summary.originalHashMatch);
}

async function cleanup(state) {
  const {platform,media,store,ingestor,prep,health,server} = state;
  if (platform && !platform.closed) {
    try { if (platform.online) await platform.stopForExit(await platform.roomsForExit()); }
    finally { platform.close(); }
  }
  for (const socket of state.sockets) socket.destroy();
  server.closeAllConnections();
  server.close();
  await prep?.close();
  health?.close();
  media.close();
  await media.waitForSaves();
  await media.renderCache.close();
  ingestor.stop();
  await store.linkmic.close();
  store.close();
}

const source = await reference();
const states = (solo?['legacy']:legacy?['legacy','caibo']:['caibo']).map(environment);
try {
  await Promise.all(states.map(start));
  const late = await pump(states,source);
  await delay(400);
  await Promise.all(states.map(end));
  const hashes = streams(source.full);
  const errors=[];
  for (const state of states) {
    try { await check(state,hashes,late); } catch(error) {errors.push(error);}
  }
  if (errors.length) throw new AggregateError(errors,'Capture comparison failed');
} finally { await Promise.all(states.map(cleanup)); }
