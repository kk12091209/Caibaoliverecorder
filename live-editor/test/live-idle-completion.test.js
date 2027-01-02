import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../server/store.js';
import {Media} from '../server/media.js';
import {Ingestor} from '../server/ingest.js';
import {LinkmicIndex} from '../server/linkmic.js';
import {BackgroundPreparation} from '../server/background-preparation.js';
import {liveMetadataReady} from '../server/render-live-state.js';

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
const ff=(...args)=>execFileSync(ffmpeg,['-v','error','-xerror',...args],{encoding:'utf8',windowsHide:true});
const hash=file=>ff('-i',file,'-map','0:v','-map','0:a','-c','copy','-bsf:v','h264_mp4toannexb','-f','streamhash','-hash','sha256','pipe:1');

const packets=(file,track)=>JSON.parse(execFileSync(ffprobe,['-v','error','-select_streams',track,'-show_packets',
  '-show_data_hash','sha256','-show_entries','packet=pts_time,dts_time,data_hash','-of','json',file],
  {windowsHide:true,maxBuffer:16*1024*1024})).packets;
function samePackets(reference,file,track){
  const actual=packets(file,track);
  assert.equal(actual.length,reference.length,track);
  for(const [i,packet] of actual.entries()){
    assert.equal(packet.data_hash,reference[i].data_hash,track+' packet '+i);
    for(const field of ['pts_time','dts_time'])
      assert.ok(Math.abs(packet[field]-reference[i][field])<.002,track+' '+field+' '+i);
  }
}

// Real index, renderer and exporter, with the clock and machine availability
// controlled separately in live-pressure-replay. No recording account or post.
test('Douyin idle handoff retains the live shard and dual export decodes without a second render',{timeout:180000},async t=>{
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-idle-tail-'));
  const data=path.join(root,'data'),file=path.join(data,'originals','douyin','42','recording.flv');
  const store=new Store(data),ingest=new Ingestor(store);
  store.projectRoot=root;store.linkmic=new LinkmicIndex(store,{ffmpeg});
  const media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software',renderCacheOptions:{minFreeBytes:0}});
  media.work=async()=>{};
  let prep,live=true;
  t.after(async()=>{
    await prep?.close();media.close();await media.waitForSaves();await media.renderCache.close();
    ingest.stop();await store.linkmic.close();store.close();await fs.rm(root,{recursive:true,force:true});
  });
  await fs.mkdir(path.dirname(file),{recursive:true});
  ff('-f','lavfi','-i','color=navy:size=320x180:rate=30','-f','lavfi','-i','sine=frequency=440:sample_rate=48000',
    '-t','135','-c:v','libx264','-preset','ultrafast','-g','30','-bf','0','-pix_fmt','yuv420p','-c:a','aac','-f','flv',file);
  const before=hash(file);
  await fs.writeFile(file.replace('.flv','.xml'),'<i><d p="3,1,25,16777215,0,0,0,0" user="test">开场</d><d p="122,1,25,16777215,0,0,0,0" user="test">收尾</d></i>');
  const session=store.createSession({status:'recording',room:0,title:'离线样本'});
  const {id}=session,source=store.addSource(id,file,0,session.created,false);
  store.setting('douyin-session:'+id,{platform:'douyin',webRid:'42'});
  // A fast-written fixture can reach the full video duration while the
  // separate chat or linkmic index still has work. Honor the real watermark.
  for(let i=0;i<100;i++){
    await ingest.tick();
    const current=store.sources(id);
    if(current[0].duration>134&&await liveMetadataReady(store,current))break;
  }
  assert.ok(await liveMetadataReady(store,store.sources(id)));
  const policy={
    evaluate:async()=>({allowed:true,tailSeconds:90,blockSeconds:30,pace:{mode:'software',readRate:2.5,maxPixels:1280*720}}),
    start:()=>({blockSeconds:30}),finish(){},
    resources:async()=>({source:'windows-native',supported:true,cores:8,acPower:true,lowPowerMode:false,
      totalMemoryBytes:16*1024**3,availableMemoryBytes:6*1024**3,cpuUsage:.2,sampledAt:Date.now()})
  };
  media.isRecording=()=>live;
  prep=new BackgroundPreparation(store,media,{idleGraceMs:0,busyReason:()=>live?'recording':'',
    liveOptions:{enabled:true,policy,context:()=>({sessionId:id,recordingCount:1,writerSource:source.id})}});
  store.preparation=media.preparation=prep;store.renderCache=media.renderCache;
  await prep.setLiveFullWhenEmpty(true);
  for(let i=0;i<3&&!prep.row(id).prepared_seconds;i++){
    await prep.tick();
    if(prep.row(id).reason==='metadata')await ingest.tick();
  }
  assert.equal(prep.row(id).prepared_seconds,30,JSON.stringify(prep.status(id)));
  const prefix=[...media.renderCache.entries.values()].find(e=>e.spec.sessionId===id&&e.spec.startMs===0);
  assert.equal(prefix.spec.endMs,30000);
  store.run("UPDATE sessions SET status='finishing' WHERE id=?",id);
  store.run('UPDATE sources SET closed=1 WHERE id=?',source.id);live=false;
  await prep.tick();assert.equal(prep.row(id).live_auto,2);
  for(let i=0;i<12&&store.sources(id)[0].closed!==2;i++)await ingest.tick();
  await store.linkmic.ensure(id);assert.equal(store.sources(id)[0].closed,2);
  store.run("UPDATE sessions SET status='finished' WHERE id=?",id);
  for(let i=0;i<8&&prep.row(id).status!=='ready';i++)await prep.tick();
  assert.equal(prep.row(id).status,'ready',JSON.stringify(prep.status(id)));
  assert.ok(prep.status(id).preparedSeconds>=134);
  assert.ok([...media.renderCache.entries.values()].some(e=>e===prefix));
  await prep.tick();assert.equal(prep.row(id).reason,'selection');
  assert.equal(store.get('SELECT COUNT(*) AS n FROM jobs').n,0);
  const job=await media.enqueue(id,{scope:'full',mode:'dual',exportDirectory:path.join(root,'exports')});
  const clean=await media.exportJob(job);
  t.diagnostic(JSON.stringify({prepared:30,reused:job.reusedVideoSeconds,rendered:job.renderedVideoSeconds,route:job.performance.route}));
  assert.ok(job.reusedVideoSeconds>=134);assert.equal(job.renderedVideoSeconds,0);
  assert.equal(hash(file),before);assert.equal(job.audioStreamCopy,true);
  samePackets(packets(file,'v:0'),clean,'v:0');
  // Follow the same closed media boundary as clean-tracks. The FLV may
  // contain an AAC packet which begins beyond the last video timestamp.
  const duration=store.sources(id)[0].duration;
  const audio=packets(file,'a:0'),expected=audio.filter(p=>Number(p.pts_time)<duration);
  t.diagnostic(JSON.stringify({duration,audioPackets:audio.length,inRange:expected.length,
    firstOutside:audio[expected.length]?.pts_time,output:packets(clean,'a:0').length}));
  assert.ok(audio.length-expected.length<=1);
  samePackets(expected,clean,'a:0');samePackets(expected,job.output.danmakuFile,'a:0');
  ff('-i',job.output.danmakuFile,'-map','0:v','-map','0:a','-f','null','-');
});
