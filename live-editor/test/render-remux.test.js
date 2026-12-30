import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Media} from '../server/media.js';
import {Store} from '../server/store.js';
import {preparedEncoderArguments,softwareEncoder} from '../server/export-encoding.js';
import {exportMetrics,recordPreparationFallback} from '../server/export-metrics.js';
import {compatibleForegroundFiles} from '../server/render-compatibility.js';
import {remuxOptions,remuxVerified} from '../server/render-remux.js';

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
const run=(...args)=>execFileSync(ffmpeg,['-v','error',...args],{encoding:'utf8',windowsHide:true});
const decoded=file=>run('-i',file,'-map','0:v:0','-f','framemd5','-').split('\n').filter(x=>!x.startsWith('#'));

test('an x264 level and VUI disagreement is confined to one interval and the quality settings stay fixed',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-avc-'));
  const store=new Store(path.join(root,'data')),media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});
  t.after(async()=>{media.close();await media.waitForSaves();store.close();await fs.rm(root,{force:true,recursive:true});});
  const encoder=softwareEncoder(),args=preparedEncoderArguments(encoder);
  const plan={profile:{encoder,fps:30,arguments:args}};
  const input=['-f','lavfi','-i','testsrc2=size=320x180:rate=30','-t','1'];
  const source={id:'input'},renders=[];
  const draw=(options,file)=>run(...input,...options,'-y',file);
  const parts=[0,1,2].map(i=>({source,from:i,to:i+1,duration:1,file:path.join(root,i+'.mp4'),cached:true}));
  for(const [i,p] of parts.entries())draw(i===1?args:[...args,'-level:v','4.1'],p.file);
  const original=parts[1].file,originalBytes=await fs.readFile(original);
  const renderer=media.renderer;
  renderer.renderVideo=async(adapted,src,from,to,file)=>{
    assert.equal(src,source);renders.push([from,to]);
    assert.deepEqual(adapted.profile.arguments,[...args,'-level:v','4.1']);
    draw(adapted.profile.arguments,file);
  };
  const files=await compatibleForegroundFiles(renderer,plan,parts,root);
  assert.equal(files[0].file,parts[0].file);assert.notEqual(files[1].file,original);
  assert.ok(renders.length<=1);
  if(renders.length)assert.deepEqual(renders,[[1,2]]);
  assert.deepEqual(await fs.readFile(original),originalBytes);
  assert.deepEqual(decoded(files[1].file),decoded(parts[0].file));
  assert.deepEqual(plan.profile.arguments,preparedEncoderArguments(encoder));
  assert.equal(files[1].verified.encodingSignature,files[0].verified.encodingSignature);
});

const profile={encoder:{id:'h264_amf',hardware:true},fps:30};
function info(clock='1/60000',level=41,privateValue='a') {
  return {metadataVersion:2,codec:'h264',videoStreams:1,audioStreams:0,bFrames:0,fps:30,frames:30,
    duration:1,startTime:0,encodingSignature:JSON.stringify(['h264','High',level,1280,720,'yuv420p','1:1',clock,privateValue])};
}
const packetList=Array.from({length:30},(_,i)=>({pts_time:i/30,dts_time:i/30,flags:i?'__':'K_'}));
const part=i=>({source:{id:'recording'},cached:true,from:i,to:i+1,duration:1,file:'shared'+i+'.mp4'});

test('a majority of older track clocks reuses the canonical clock without re-encoding or touching any lease',async()=>{
  const parts=[0,1,2].map(part),op={},copies=[];
  const media={exportContext:{getStore:()=>op},process:async args=>copies.push(args.at(-1)),probePackets:async()=>packetList};
  const renderer={media,encodedInfo:new Map(),inspect:async file=>/^shared[01]/.test(file)?info('1/90000'):info()};
  const files=await compatibleForegroundFiles(renderer,{profile},parts,'private');
  assert.deepEqual(copies,[files[0].file,files[1].file]);
  assert.ok(copies.every(name=>path.dirname(name)==='private'));
  assert.equal(op.remuxedBlocks,2);assert.equal(op.compatibilityRepairs,undefined);
  assert.ok(parts.every(p=>p.cached));assert.equal(files[2].file,'shared2.mp4');
});

test('copy never lowers AVC level, conceals a changed header or accepts a damaged packet clock',async()=>{
  const target=info().encodingSignature;
  for(const bad of [info('1/60000',51),info('1/90000',41,'different'),{...info('1/90000'),frames:29}])
    assert.equal(remuxOptions(bad,target,part(0),profile),undefined);
  assert.deepEqual(remuxOptions(info('1/60000',31),target,part(0),profile),['-bsf:v','h264_metadata=level=4.1']);
  const media={process:async()=>{},probePackets:async()=>packetList.with(14,packetList[13])};
  assert.equal(await remuxVerified({media,inspect:async()=>info()},part(0),'output',target,profile,[]),false);
  for(const fields of [{code:'ENOSPC'},{code:'EACCES'},{code:'EIO'},{code:'EBUSY'},{code:'MEDIA_STALLED'},
    {code:'EXPORT_CANCELLED'},{name:'AbortError'},{savePending:true},{automaticYield:true}]){
    const error=Object.assign(Error('stop'),fields);
    media.process=async()=>{throw error;};
    await assert.rejects(remuxVerified({media},part(0),'output',target,profile,[]),e=>e===error);
  }
});

test('unreadable, short and changed parts are isolated, diagnostics never include stream text or full paths',async()=>{
  const parts=Array.from({length:10},(_,i)=>part(i)),renders=[];
  const op={controller:new AbortController(),stages:{},started:performance.now(),route:'prepared-v9'};
  const media={exportContext:{getStore:()=>op}};
  const pipeline={media,encodedInfo:new Map(),inspect:async file=>{
    if(file===part(1).file)throw Object.assign(Error('/private/path'),{code:'INVALID_VIDEO_PART'});
    if(file===part(2).file)return {...info(),frames:29};
    if([part(3).file,part(4).file].includes(file))return info('1/60000',41,'private-hash');
    return info();
  },renderVideo:async(_plan,_source,from)=>renders.push(from)};
  await compatibleForegroundFiles(pipeline,{profile},parts,'private');
  assert.deepEqual(renders,[1,2,3,4]);
  assert.equal(op.conflicts.count,4);assert.equal(op.conflicts.samples.length,3);
  assert.equal(op.compatibilityRepairs,4);
  const result=exportMetrics({id:'test',mode:'danmaku'},op);
  assert.match(result.summary,/缺少编码信息/);assert.match(result.summary,/编码头/);
  recordPreparationFallback(op,Error('/private/path'),op.started);
  assert.doesNotMatch(JSON.stringify(exportMetrics({id:'test',mode:'danmaku'},op)),/private/);
});
