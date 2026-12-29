import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {beginAssSample, parallelAssGraph, renderAss} from '../server/dense-ass.js';
import {assText, Media} from '../server/media.js';
import {layoutComments} from '../server/render-plan.js';

const resources = async () => ({cores:10,total:16*1024**3,available:6*1024**3,cpuUsage:.2});
const machine = () => ({idlePolicy:{resources}, isRecording:()=>false});
const spec = {
  width:1920, height:1080, size:30, fps:60, from:0, to:20, before:'fps=60', ass:'ass=part.ass',
  encoder:{hardware:true,id:'h264_videotoolbox'},
  events:Array.from({length:600},(_,i)=>({time:i/30, end:i/30+6, text:'密集弹幕保留原始样式速度和全部画面用于对照'+i}))
};
const count = graph => Number(graph?.join(' ').match(/select=n=(\d+)/)?.[1] || 1);

const stock = fileURLToPath(new URL('../../.tools/runtime/ffmpeg/ffmpeg',import.meta.url));
const cooperativeTool=fileURLToPath(new URL('../../.tools/ass-9.0.2-v3/ffmpeg',import.meta.url));
const modernRenderer=await fs.lstat(cooperativeTool).then(()=>cooperativeTool,
  ()=>fileURLToPath(new URL('../../.tools/ass-9.0.2-v2/ffmpeg',import.meta.url)));
const renderer=await fs.lstat(modernRenderer).then(()=>modernRenderer,
  ()=>fileURLToPath(new URL('../../.tools/ass-9.0.2-v1/ffmpeg',import.meta.url)));
const source = {codec:'h264',pixelFormat:'yuv420p',videoStreams:1,audioStreams:1,audioCodec:'aac'};
const full = {...spec,fullSource:source};
const recording = () => ({...machine(),ffmpeg:stock,isRecording:()=>true});
async function installed(){
  if(process.platform!=='darwin'||process.arch!=='arm64')return false;
  try {
    const tool=await fs.lstat(renderer);
    return tool.isFile() && !!(tool.mode&0o100) && tool.mtimeMs>=(await fs.stat(stock)).mtimeMs;
  } catch { return false; }
}

test('full ASS uses one recording slot and excludes custom tools, clips, sparse chat and unmeasured inputs',async()=>{
  const media=recording();
  media.idlePolicy.resources=()=>assert.fail('no extra worker may be requested');
  const tool=(graph,permit,exe)=>{assert.equal(graph,undefined);assert.equal(permit,undefined);return exe;};
  assert.equal(await renderAss(media,full,tool),await installed()?renderer:undefined);
  for(const item of [spec,{...full,fps:30},{...full,events:full.events.slice(0,50)},
    {...full,encoder:{id:'libx264'}},{...full,encoder:{id:'h264_nvenc',hardware:true}},
    ...[{codec:'hevc'},{pixelFormat:'yuv420p10le'},{videoStreams:2},{audioStreams:2},{audioCodec:'opus'}]
      .map(patch=>({...full,fullSource:{...source,...patch}}))]){
    assert.equal(await renderAss(media,item,tool),undefined);
  }
  assert.equal(await renderAss({...media,ffmpeg:'external/ffmpeg'},full,tool),undefined);
});

test('a failed local renderer retries once with a fresh input on the stock tool and stays disabled',async t=>{
  if(!await installed())return t.skip('local Apple silicon renderer not built');
  for(const failure of [Object.assign(new Error('missing'),{path:renderer,code:'ENOENT'}),
    Object.assign(new Error('unsupported local filter'),{assToolFailure:true})]){
    const media=recording(),attempts=[];
    const run=(graph,permit,exe)=>{
      attempts.push(exe??stock);
      if(exe)throw failure;
      return attempts.length;
    };
    assert.equal(await renderAss(media,full,run),2);
    assert.equal(await renderAss(media,full,run),3);
    assert.deepEqual(attempts,[renderer,stock,stock]);
    let count=0;
    await assert.rejects(renderAss(recording(),full,(_g,_p,exe)=>{
      count++;if(exe)throw failure;throw new Error('stock failed');
    }),/stock failed/);
    assert.equal(count,2);
  }
});

test('cancel, missing input, write failure and disk pressure never restart a local recording export',async t=>{
  if(!await installed())return t.skip('local Apple silicon renderer not built');
  for(const failure of [
    Object.assign(new Error('missing'),{path:'source.flv',code:'ENOENT'}),
    Object.assign(new Error('No space left on device'),{assToolFailure:true}),
    Object.assign(new Error('input'),{code:'EIO'}),
    Object.assign(new Error('cancelled'),{name:'AbortError'}),
    Object.assign(new Error('busy'),{code:'EBUSY',assToolFailure:true})
  ]){
    const media=recording();let starts=0;
    await assert.rejects(renderAss(media,full,(_g,_p,exe)=>{starts++;assert.equal(exe,renderer);throw failure;}),err=>err===failure);
    assert.equal(starts,1);
    assert.equal(await renderAss(media,full,(_g,_p,exe)=>exe),renderer);
  }
  const controller=new AbortController();
  let starts=0;
  await assert.rejects(renderAss(recording(),{...full,signal:controller.signal},()=>{
    starts++;controller.abort();throw Object.assign(new Error('closed'),{assToolFailure:true});
  }),/closed/);
  assert.equal(starts,1);
});

test('extra subtitle passes use spare capacity only for dense measured profiles',async()=>{
  assert.equal(await renderAss(machine(),spec,count),3);
  assert.equal(await renderAss({...machine(),foregroundBatches:[{capacity:2}]},spec,count),2);
  assert.equal(await renderAss({...machine(),foregroundBatches:[{capacity:4}]},spec,count),1);
  for(const patch of [{encoder:{id:'libx264'}},{encoder:{id:'h264_nvenc',hardware:true}},{fps:30},
    {size:12},{size:80},{width:4096},{height:720},{to:4},{events:spec.events.slice(0,60)},
    {events:spec.events.map(event=>({...event,text:'好'}))},
    {events:spec.events.map(event=>({...event,time:19.9,end:22}))}]){
    assert.equal(await renderAss(machine(),{...spec,...patch},count),1);
  }
  for(const settings of [{cores:4},{total:4*1024**3},{available:500*1024**2},{available:NaN},{available:Infinity},
    {cpuUsage:.8},{cpuUsage:NaN},{cpuUsage:null},{cpuUsage:-1}]){
    const media=machine();media.idlePolicy.resources=async()=>({...await resources(),...settings});
    assert.equal(await renderAss(media,spec,count),1);
  }
  const media=machine();
  media.idlePolicy.resources=async()=>{media.isRecording=()=>true;return resources();};
  assert.equal(await renderAss(media,spec,count),1);
  assert.equal(await renderAss({},spec,count),1);
});

test('a recent CPU counter covers setup time but never overrides current load or recording',async t=>{
  const media=machine();
  media.idlePolicy.resources=async()=>({...await resources(),cpuUsage:undefined});
  let reads=0,ms=100,free=80;
  t.mock.method(os,'cpus',()=>{
    reads++;
    const times={user:ms-free,idle:free};
    ms+=100;free+=80;
    return [{times}];
  });
  const first=beginAssSample();
  first.at-=80;
  assert.equal(await renderAss(media,{...spec,cpuStart:first},count),3);
  assert.equal(reads,2);
  const busy=beginAssSample();
  busy.at-=80;free-=70;
  assert.equal(await renderAss(media,{...spec,cpuStart:busy},count),1);
  assert.equal(reads,4);
  const stale=beginAssSample();
  stale.at-=1000;
  assert.equal(await renderAss(media,{...spec,cpuStart:stale},count),3);
  assert.equal(reads,7);
  const recording=beginAssSample();
  media.isRecording=()=>true;
  assert.equal(await renderAss(media,{...spec,cpuStart:recording},count),1);
  assert.equal(reads,8);
});

test('an interactive request, overlapping batches and explicit serial policies keep the normal filter',async()=>{
  for (const patch of [
    {previews:new Map([['playing',{}]])},{interactiveChildren:new Set([{}])},
    {scheduler:{queue:[{kind:'interactive'}]}},{scheduler:{active:new Set([{kind:'interactive'}])}},
    {foregroundBatches:[{capacity:1}],backgroundBatches:[{capacity:1}]},
    {idlePolicy:{mode:'single',resources}},{idlePolicy:{mode:'legacy',resources}}
  ]) assert.equal(await renderAss({...machine(),...patch},spec,count),1);
  for (const patch of [{cpuUsage:.55},{total:8*1024**3},{available:5*1024**3}]) {
    const media=machine();media.idlePolicy.resources=async()=>({...await resources(),...patch});
    assert.equal(await renderAss(media,spec,count),2);
  }
  const media=machine();media.foregroundBatches=[{capacity:2}];
  media.idlePolicy.resources=async()=>({...await resources(),cpuUsage:.5});
  assert.equal(await renderAss(media,spec,count),1);
});

test('a recording or preview starting in the scheduler queue downgrades before opening the input',async t=>{
  for(const kind of ['recording','interactive','workers','cancel']){
    const media=new Media({root:os.tmpdir()},{idleRenderOptions:{resources}});
    t.after(()=>media.close());
    let recording=false,opened=0;
    media.isRecording=()=>recording;
    const actual=[],attempts=[];
    const block=Promise.withResolvers(),queued=Promise.withResolvers();
    const occupy=Array.from({length:2},()=>media.scheduled('foreground',null,()=>block.promise));
    const controller=new AbortController();
    media.processInternal=async(args,options)=>{
      actual.push(count(args));
      options.input();
    };
    const task=renderAss(media,{...spec,signal:controller.signal},(graph,parallelAss)=>{
      attempts.push(count(graph));
      const result=media.processExportVideo(graph??['-vf','ass=part.ass'],{
        signal:controller.signal,parallelAss,input:()=>{opened++;}});
      queued.resolve();
      return result;
    });
    await queued.promise;
    assert.equal(media.scheduler.queue.length,1);
    if(kind==='recording')recording=true;
    if(kind==='interactive')media.previews.set('in-use',{});
    if(kind==='workers')media.foregroundBatches.add({capacity:2});
    if(kind==='cancel')controller.abort();
    block.resolve();
    if(kind==='cancel')await assert.rejects(task,{name:'AbortError'});
    else await task;
    await Promise.all(occupy);
    media.previews.clear();media.foregroundBatches.clear();recording=false;
    assert.deepEqual(attempts,kind==='cancel'?[3]:[3,1]);
    assert.deepEqual(actual,kind==='cancel'?[]:[1]);
    assert.equal(opened,kind==='cancel'?0:1);
    assert.equal(await renderAss(media,spec,count),3);
  }
});

test('new work yields spare capacity, in-flight parallel exports lower only their own priority and finish',async t=>{
  const media=new Media({root:os.tmpdir()},{idleRenderOptions:{resources}});
  t.after(()=>media.close());
  let recording=false;
  media.isRecording=()=>recording;
  let child,starts=0;
  const priorities=[];
  t.mock.method(os,'setPriority',(pid,priority)=>{priorities.push([pid,priority]);});
  media.spawnTracked=(_exe,_args,opts)=>{
    starts++;
    child=spawn(process.execPath,['-e',
      'const fs=require("node:fs");fs.writeSync(3,"frame=1\\n");setTimeout(()=>fs.writeSync(3,"frame=2\\n"),80);'],opts);
    recording=true;
    return child;
  };
  await renderAss(media,spec,(graph,parallelAss)=>{
    assert.equal(count(graph),3);
    return media.processExportVideo(graph,{parallelAss});
  });
  assert.equal(starts,1);
  assert.equal(child.exitCode,0);
  assert.deepEqual(priorities,[[child.pid,os.constants.priority.PRIORITY_BELOW_NORMAL],[child.pid,os.constants.priority.PRIORITY_LOW]]);
  assert.equal(media.children.size,0);
  assert.equal(await renderAss(media,spec,count),1);
  recording=false;
  assert.equal(await renderAss(media,spec,count),3);
});

test('two simultaneous workers need memory for both and a late policy change prevents parallel launch',async()=>{
  const media=machine();
  media.foregroundBatches=[{capacity:2}];
  media.idlePolicy.resources=async opts=>{
    assert.equal(opts.maxAgeMs,5000);
    return {...await resources(),available:4.5*1024**3};
  };
  assert.equal(await renderAss(media,spec,count),1);
  media.foregroundBatches=[];
  assert.equal(await renderAss(media,spec,count),2);
  media.idlePolicy.resources=async()=>{
    media.foregroundBatches=[{capacity:2}];
    return resources();
  };
  assert.equal(await renderAss(media,spec,count),1);
});

test('unavailable filters fall back once per service and never hide storage errors or cancellation',async()=>{
  const media=machine(),calls=[];
  const render=graph=>{calls.push(count(graph));if(graph)throw Error("No such filter: 'interleave'");return 1;};
  assert.equal(await renderAss(media,spec,render),1);
  assert.equal(await renderAss(media,spec,render),1);
  assert.deepEqual(calls,[3,1,1]);
  for(const code of ['EIO','ENOSPC','SOURCE_CHANGED','EXPORT_CANCELLED','ETIMEDOUT']){
    const error=Object.assign(new Error('Error initializing filter'),{code});let runs=0;
    await assert.rejects(renderAss(machine(),spec,()=>{runs++;throw error;}),{code});
    assert.equal(runs,1);
  }
  const c=new AbortController();
  await assert.rejects(renderAss(machine(),{...spec,signal:c.signal},graph=>{
    assert.ok(graph);c.abort();throw Error('Error initializing filter');
  }),/initializing filter/);
});

test('interleaved ASS keeps every source frame, including odd tails and nonzero timestamps', {skip: process.platform!=='darwin'},async t=>{
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-ass-'));
  t.after(()=>fs.rm(folder,{recursive:true,force:true}));
  const style={size:.6,opacity:73,speed:1,areaTop:.1,areaHeight:.7,fps:60};
  const rows=layoutComments(Array.from({length:50},(_,i)=>({time:i/25,text:'D'+i,id:String(i),type:'d',highlighted:i%4===0})),{style,width:320,height:180});
  await fs.writeFile(path.join(folder,'part.ass'),assText(rows,320,180,null,style));
  for(const [rate,seconds,offset] of [[30,1,0],[60,1.016667,0],['30000/1001',1.2,.123],[25,1.24,.65]]){
    const before='settb=AVTB,setpts=PTS+'+offset+'/TB,fps=60';
    const draw=lanes=>{
      const filters=lanes===1 ? ['-map','0:v:0','-vf',before+',ass=part.ass'] :
        [...parallelAssGraph(lanes,before,'ass=part.ass','',60),'-map','[danmaku]'];
      return execFileSync(process.env.FFMPEG_PATH || 'ffmpeg',['-v','error','-copyts','-f','lavfi','-i',
        'testsrc2=size=320x180:rate='+rate+':duration='+seconds,...filters,'-r','60','-pix_fmt','yuv420p',
        '-f','framehash','-hash','sha256','-'],{cwd:folder,encoding:'utf8',timeout:15000});
    };
    const reference=draw(1);
    assert.ok(reference.split('\n').length>50);
    assert.equal(draw(2),reference);
    assert.equal(draw(3),reference);
  }
});

test('gift overlay acceleration uses only a verified image-capable helper and never duplicates the filter graph',async()=>{
  const gift={...full,giftLayer:true,width:720,height:1280};
  const output=(graph,permit,tool)=>{assert.equal(graph,undefined);assert.equal(permit,undefined);return tool;};
  const expected=renderer===modernRenderer&&await installed()?modernRenderer:undefined;
  assert.equal(await renderAss(recording(),gift,output),expected);
  assert.equal(await renderAss({...recording(),ffmpeg:'custom'},gift,output),undefined);
  assert.equal(await renderAss(recording(),{...gift,encoder:{id:'libx264'}},output),undefined);
  assert.equal(await renderAss(recording(),{...gift,fullSource:{...source,codec:'hevc'}},output),undefined);
  assert.equal(await renderAss(recording(),{...gift,fullSource:undefined},output),undefined);
});
