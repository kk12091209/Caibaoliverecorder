import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/store.js';
import { Ingestor } from '../server/ingest.js';
import { Media } from '../server/media.js';
import { layoutComments, visibleComments, commentSignature } from '../server/render-plan.js';
import { patchIntervals, changedSeconds, commentWindows } from '../server/comment-patch.js';
import { layoutDanmaku } from '../src/danmaku-layout.js';
import { danmakuGeometry } from '../shared/danmaku-style.js';
import { customRow } from '../shared/custom-messages.js';
import { DANMAKU_STYLE_SETTING, DEFAULT_DANMAKU_STYLE } from '../shared/danmaku-style.js';

const manual={id:'custom-00000000-0000-4000-8000-000000000001',time:221,user:'测试',text:'手工插入的弹幕'};
test('two hours of captured chat keep all other trajectories after edits, insertions, retiming and removal',()=>{
  const input=Array.from({length:21600},(_,n)=>({id:String(n),type:'d',time:n/3+.1,text:'原始弹幕 '+n,user:'观众',color:'16777215'}));
  const options={width:720,height:1280,style:{...DEFAULT_DANMAKU_STYLE,size:1},highlighted:[]};
  const baseline=layoutComments(input,options);
  function changed(layout,old=baseline){
    const dirty=[];
    for(let s=0;s<7200;s+=60){
      const digest=rows=>commentSignature(visibleComments(rows,{},s,s+60));
      if(digest(old)!==digest(layout))dirty.push(s);
    }
    return dirty;
  }
  const extra=layoutComments([...input,customRow(manual)],options);
  assert.deepEqual(changed(extra),[180]);
  assert.deepEqual(extra.filter(m=>!m.custom),baseline);
  const correction=layoutComments(input,{...options,messageEdits:{663:{user:'观众',text:'长文字改变了速度'.repeat(10)}}});
  assert.deepEqual(changed(correction),[180]);
  const name=layoutComments(input,{...options,messageEdits:{663:{user:'新昵称',text:input[663].text}}});
  assert.deepEqual(changed(name),[],'a hidden nickname is not part of the displayed image');
  assert.deepEqual(correction.filter(m=>m.id!=='663'),baseline.filter(m=>m.id!=='663'));
  const edge=layoutComments([...input,customRow({...manual,time:3599})],options);
  assert.deepEqual(changed(edge),[3540,3600]);
  assert.deepEqual(changed(edge,extra),[180,3540,3600]);
  assert.deepEqual(changed(baseline,edge),[3540,3600]);
});

test('local repair uses measured keyframes and skips unsafe or excessively fragmented copies',()=>{
  const index={frames:3600,keys:[0,70,209,599,702,1020,2500,3154]};
  assert.deepEqual(patchIntervals(index,[10,11,12],60),{redraw:421,spans:[
    {first:0,last:599,changed:false},{first:599,last:1020,changed:true},{first:1020,last:3600,changed:false}
  ]});
  assert.equal(patchIntervals(null,[1],60),undefined);
  assert.equal(patchIntervals({...index,keys:[0]},[1],60),undefined);
  assert.equal(patchIntervals({...index,keys:Array.from({length:60},(_,i)=>i*60)},[1,3,5,7,9],60),undefined);
  assert.equal(changedSeconds({fixed:'a',cells:['a']},{fixed:'b',cells:['b']}),undefined);
  assert.deepEqual(changedSeconds({fixed:'a',cells:['a','b']},{fixed:'a',cells:['b','b']}),[0]);
});

test('a remote interview preserves local edits on unaffected blocks and other sources',()=>{
  const spec={fixedHash:'fixed',sourceId:'one',startMs:60000,endMs:120000};
  const snapshot={excluded:new Set()},plan={layout:[],profile:{fps:60},snapshot};
  for(const key of ['linkmicEvents','cameraEvents']){
    const index=(source,time,end)=>commentWindows({...plan,[key]:[{source,time,end}]},spec);
    assert.equal(index('one',30,60).cells.length,60);
    assert.equal(index('one',120,171).cells.length,60);
    assert.equal(index('two',70,80).cells.length,60);
    assert.equal(index('one',30,60.01),undefined);
    assert.equal(index('one',119.99,150),undefined);
  }
});

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
const run=(program,...args)=>execFileSync(program,['-v','error',...args],{maxBuffer:12*1024**2,windowsHide:true});
const digest=async name=>createHash('sha256').update(await fs.readFile(name)).digest('hex');
const packets=name=>run(ffprobe,'-select_streams','v:0','-show_packets','-show_data_hash','sha256',
  '-show_entries','packet=pts_time,dts_time,duration_time,data_hash','-of','csv=p=0',name).toString().trim().split('\n');
const pixels=(file,time)=>run(ffmpeg,'-ss',String(time),'-i',file,'-frames:v','1','-pix_fmt','gray','-f','rawvideo','pipe:1');
const visible=(file,time)=>pixels(file,time).some(v=>v>155);

async function fixture(t,fps=60,duration=121,audio=true) {
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-patch-test-'));
  const file=path.join(root,'source.flv'),store=new Store(path.join(root,'data')),ingest=new Ingestor(store);
  store.projectRoot=root;store.defaultExportRoot=path.join(root,'exports');
  store.setting(DANMAKU_STYLE_SETTING,{...DEFAULT_DANMAKU_STYLE,fps});
  let media,work;
  const close=async()=>{media.close();await media.waitForSaves();await media.renderCache.close();};
  function open(){
    media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software',renderCacheOptions:{maxBytes:Infinity,minFreeBytes:0}});
    work=media.work.bind(media);media.work=()=>{};
  }
  open();
  t.after(async()=>{await close();ingest.stop();store.close();await fs.rm(root,{recursive:true,force:true});});
  run(ffmpeg,'-f','lavfi','-i','color=c=black:size=256x144:rate=30',
    ...(audio?['-f','lavfi','-i','sine=frequency=481:sample_rate=48000']:[]),'-t',String(duration),
    '-c:v','libx264','-preset','ultrafast','-bf','0','-g','60','-pix_fmt','yuv420p',...(audio?['-c:a','aac']:['-an']),'-f','flv','-y',file);
  const session=store.createSession({status:'finished',title:'isolated'}),id=session.id;
  const source=store.addSource(id,file,0,'2026-12-01T00:00:00Z',true);
  await fs.writeFile(source.xml,'<i><d p="21.4,1,25,16777215,0,0,1,0" user="v">BEFORE</d></i>');
  for(let n=0;n<100&&store.sources(id)[0].closed!==2;n++)await ingest.tick();
  assert.equal(store.sources(id)[0].closed,2);
  const edit=changes=>store.saveEdit(id,{...store.edit(id),...changes});
  const prepare=async()=>{
    const reports=[];
    for(let i=0;i<8;i++){
      const r=await media.prepareNext(id);
      reports.push(r);
      if(r.done)return reports;
    }
    assert.fail('cache was not completed');
  };
  const queue=()=>media.enqueue(id,{mode:'dual',scope:'full',exportDirectory:store.defaultExportRoot},{autoPost:id});
  const finish=async job=>{
    await work();
    const row=store.get('SELECT * FROM jobs WHERE id=?',job.id);
    assert.equal(row.status,'done',row.error);
    const data=JSON.parse(row.data);
    assert.equal(data.preparationFallback,undefined);
    return {...data,clean:row.file,baked:data.output.danmakuFile};
  };
  return {store,id,prepare,edit,queue,finish,work:()=>work(),get media(){return media;},restart:async()=>{await close();open();}};
}

test('60 fps export corrects eight seconds, preserves a queued snapshot and every unchanged packet after restart',async t=>{
  const f=await fixture(t);
  await f.prepare();
  const verified=[...f.media.renderCache.entries.values()].map(entry=>entry.file);
  assert.ok(verified.length>=2&&verified.every(file=>f.media.renderer.encodedInfo.has(file)));
  assert.ok(![...f.media.renderer.encodedInfo.keys()].some(file=>path.basename(file)==='partial.mp4'));
  const before=await f.finish(await f.queue());
  assert.equal(before.renderedVideoSeconds,0);
  const original=await digest(before.baked),clean=await digest(before.clean);
  await f.restart();
  const message=f.store.messages(f.id)[0];
  f.edit({messageEdits:{[message.id]:{user:'u',text:'CORRECTED AND LONGER'}}});
  const queued=await f.queue();
  f.edit({messageEdits:{},customMessages:[{...manual,time:59}]});
  const corrected=await f.finish(queued);
  assert.equal(corrected.renderedVideoSeconds,8,JSON.stringify(corrected.performance));
  assert.equal(corrected.performance.patchCount,1);
  assert.notEqual(corrected.baked,before.baked);
  const old=packets(before.baked),newer=packets(corrected.baked);
  assert.equal(old.length,newer.length);
  assert.ok(old.slice(20*60,28*60).some((v,i)=>v!==newer[20*60+i]));
  assert.ok(old.every((v,i)=>(i>=20*60&&i<28*60)||v===newer[i]),'untouched GOPs must be stream-copied');
  assert.equal(visible(corrected.baked,61),false);
  const cross=await f.finish(await f.queue());
  assert.equal(cross.renderedVideoSeconds,8,JSON.stringify(cross.performance));
  assert.equal(cross.performance.patchCount,2);
  assert.ok(visible(cross.baked,59.9)&&visible(cross.baked,60.1)&&visible(cross.baked,63));
  assert.equal(visible(cross.clean,61),false);
  assert.equal(await digest(before.baked),original);assert.equal(await digest(before.clean),clean);
  assert.equal(f.store.get('SELECT text FROM danmaku WHERE id=?',message.id).text,'BEFORE');
  assert.ok([...f.media.renderCache.entries.values()].every(e=>!e.leases));
});

test('30 fps background repairs only the affected keyframe groups and a full undo reuses the retained original',async t=>{
  const f=await fixture(t,30);
  await f.prepare();
  await f.restart();
  f.edit({customMessages:[{...manual,time:59}]});
  const changes=await f.prepare();
  assert.equal(changes.reduce((n,v)=>n+(v.patchCount||0),0),2,JSON.stringify(changes));
  assert.equal(changes.reduce((n,v)=>n+(v.patchSeconds||0),0),12);
  const result=await f.finish(await f.queue());
  assert.equal(result.renderedVideoSeconds,0);
  assert.ok(visible(result.baked,59.9)&&visible(result.baked,60.1));
  f.edit({customMessages:[]});
  const undo=await f.prepare();
  assert.equal(undo[0].done,true);assert.equal(undo[0].performance.stages.render,undefined);
  const restored=await f.finish(await f.queue());
  assert.equal(visible(restored.baked,61),false);
  assert.equal(restored.renderedVideoSeconds,0);
});

test('failed splices retry one block, while cancellation releases the donor and preserves every verified cache file',async t=>{
  const f=await fixture(t);
  await f.prepare();
  const old=Array.from(f.media.renderCache.entries.values());
  const hashes=await Promise.all(old.map(e=>digest(e.file)));
  f.edit({customMessages:[{...manual,time:12}]});
  const render=f.media.renderer.renderVideo.bind(f.media.renderer),calls=[];
  f.media.renderer.renderVideo=async(...args)=>{
    calls.push([args[2],args[3]]);
    return render(...args);
  };
  const process=f.media.process.bind(f.media);
  f.media.process=async(args,options)=>{
    if(args.includes('repair.txt'))throw Error('unsupported splice');
    return process(args,options);
  };
  const out=await f.finish(await f.queue());
  assert.equal(out.renderedVideoSeconds,60);
  assert.deepEqual(calls,[[12,18],[0,60]]);
  assert.equal(visible(out.baked,14),true);
  const controller=new AbortController();
  f.media.process=async(args,options)=>{
    if(args.includes('repair.txt'))controller.abort();
    return process(args,options);
  };
  calls.length=0;
  await assert.rejects(f.media.prepareNext(f.id,{signal:controller.signal}),err=>err.name==='AbortError'||err.code==='PREP_CANCELLED');
  assert.deepEqual(calls,[[12,18]]);
  assert.equal(f.media.renderCache.entries.size,old.length);
  assert.ok(old.every(entry=>entry.leases===0));
  assert.deepEqual(await Promise.all(old.map(e=>digest(e.file))),hashes);
});

test('a partial or corrupt optional index cannot authorize a splice after relaunch',async t=>{
  const f=await fixture(t);
  await f.prepare();
  const first=[...f.media.renderCache.entries.values()].find(e=>e.spec.startMs===0);
  const manifest=path.join(first.directory,'manifest.json');
  const data=JSON.parse(await fs.readFile(manifest,'utf8'));
  assert.ok(data.commentIndex.windows.cells.length===60);
  data.commentIndex.windows.cells[10]='f'.repeat(64);
  await fs.writeFile(manifest,JSON.stringify(data));
  await f.restart();
  f.edit({customMessages:[{...manual,time:14}]});
  const result=await f.finish(await f.queue());
  assert.equal(result.renderedVideoSeconds,60);
  assert.equal(result.performance.patchCount,undefined);
  assert.ok(visible(result.baked,15));
  assert.ok([...f.media.renderCache.entries.values()].every(e=>e.leases===0));
});

test('a pre-upgrade cache can supply a local repair only after its complete old visual key matches',async t=>{
  const f=await fixture(t);
  await f.prepare();
  for(const entry of f.media.renderCache.entries.values()){
    const manifest=path.join(entry.directory,'manifest.json');
    const data=JSON.parse(await fs.readFile(manifest,'utf8'));
    delete data.commentIndex;
    await fs.writeFile(manifest,JSON.stringify(data));
  }
  await f.restart();
  const message=f.store.messages(f.id)[0];
  f.edit({messageEdits:{[message.id]:{user:'v',text:'UPGRADED'}}});
  const output=await f.finish(await f.queue());
  assert.equal(output.performance.patchCount,1);
  assert.equal(output.renderedVideoSeconds,8);
  f.edit({messageEdits:{},customMessages:[{...manual,time:59}]});
  const changes=await f.prepare();
  assert.equal(changes.reduce((n,v)=>n+(v.patchSeconds||0),0),8);
});

test('a highlighted nickname in dense chat cannot reroute later captured rows; preview agrees',()=>{
  const raw=Array.from({length:2400},(_,i)=>({id:String(i),time:i/9+.1,type:'d',text:'原始弹幕 '+i+'呀'.repeat(i%17),user:'viewer',color:'16777215'}));
  const style=DEFAULT_DANMAKU_STYLE,highlightStyle={scale:3,showSender:true,color:'#90FF7A'};
  const options={width:720,height:1280,rate:50,style,highlightStyle};
  const ref=layoutComments(raw,{...options,highlighted:[]});
  const actual=layoutComments(raw,{...options,highlighted:['202']});
  assert.deepEqual(actual.filter(m=>m.id!=='202'),ref.filter(m=>m.id!=='202'));
  assert.match(actual[202].text,/^viewer：/);
  const g=danmakuGeometry(options.height,style);
  const preview=layoutDanmaku(raw.map(m=>({...m,highlighted:m.id==='202'})),{
    width:options.width,height:options.height,exportLayout:true,localHighlights:true,highlightStyle,
    fontSize:g.size,lineHeight:g.lineHeight,top:g.top,maxLanes:g.lanes,clipTop:g.clipTop,clipBottom:g.clipBottom});
  assert.deepEqual([...preview.values()],actual);
});

test('background work far from a saved edit may finish; nearby motion and a changed range interrupt',async t=>{
  const f=await fixture(t),renderer=f.media.renderer;
  const before=f.store.edit(f.id),plan=await renderer.describe(f.id,before);
  plan.preparing=true;
  const current={sessionId:f.id,blocks:[plan.blocks[1]],plan};
  renderer.operations.add(current);
  try{
    const update=(overrides)=>renderer.canFinishAfterEdit(f.id,before,{...before,...overrides});
    const message=f.store.messages(f.id)[0];
    assert.equal(update({messageEdits:{[message.id]:{text:'new',user:'test'}}}),true);
    assert.equal(update({customMessages:[{...manual,time:1}]}),true);
    assert.equal(update({customMessages:[{...manual,time:55}]}),false);
    assert.equal(update({customMessages:[{...manual,time:60}]}),false);
    assert.equal(update({ranges:[{start:0,end:7}]}),false);
    current.blocks=[plan.blocks[0]];
    assert.equal(update({messageEdits:{[message.id]:{text:'new',user:'test'}}}),false);
    assert.equal(update({highlighted:[message.id]}),false);
    plan.live=true;
    assert.equal(update({customMessages:[{...manual,time:103}]}),false);
  }finally{renderer.operations.delete(current);}
});

const audioPackets=file=>run(ffprobe,'-select_streams','a:0','-show_packets','-show_data_hash','sha256',
  '-show_entries','packet=pts_time,dts_time,duration_time,data_hash','-of','csv=p=0',file).toString();

for(const audio of [true,false])test('prepared dual uses one reader and matches independent copies including '+(audio?'the AAC offset':'silent video'),async t=>{
  const f=await fixture(t,30,302,audio);
  await f.prepare();
  const process=f.media.processInternal.bind(f.media);
  const commands=[];
  let reject=false;
  f.media.processInternal=(args,options)=>{
    commands.push(args);
    if(reject&&args.includes('pair.txt'))throw Error('reserved_moov_size is too small, needed 100 additional');
    return process(args,options);
  };
  const first=await f.finish(await f.queue());
  assert.equal(first.performance.combinedMux,true,JSON.stringify(first.performance));
  assert.equal(first.renderedVideoSeconds,0);
  assert.equal(commands.filter(args=>args.includes('pipe:0')).length,1);
  assert.ok(commands.some(args=>args.includes('pair.txt')&&args.includes('final-danmaku.mp4')&&args.includes('final.mp4')));
  reject=true;
  const fallback=await f.finish(await f.queue());
  assert.equal(fallback.performance.combinedFallback,true);
  assert.equal(fallback.renderedVideoSeconds,0);
  assert.ok(!commands.some(args=>args.includes('-frames:v')));
  for(const key of ['clean','baked']){
    const fast=packets(first[key]),normal=packets(fallback[key]);
    assert.equal(fast.length,normal.length);
    assert.equal(fast.findIndex((value,n)=>value!==normal[n]),-1);
    const sound=audioPackets(first[key]);
    assert.equal(sound.length>0,audio);
    assert.ok(sound===audioPackets(fallback[key]),'audio packet timestamps and bytes stay identical');
  }
});

test('removing one of two local messages can splice two cached revisions with zero new frames',async t=>{
  const f=await fixture(t);
  await f.prepare();
  const a={...manual,time:10};
  const b={...manual,id:'custom-00000000-0000-4000-8000-000000000002',time:43,text:'KEEP'};
  f.edit({customMessages:[a,b]});
  await f.prepare();
  const both=await f.finish(await f.queue());
  assert.ok(visible(both.baked,12)&&visible(both.baked,45));
  await f.restart();
  f.edit({customMessages:[b]});
  const result=await f.finish(await f.queue());
  assert.equal(result.renderedVideoSeconds,0,JSON.stringify(result.performance));
  assert.equal(result.performance.patchCount,1);
  assert.equal(result.performance.stages.render,undefined);
  assert.ok(!visible(result.baked,12)&&visible(result.baked,45));
  assert.ok(visible(both.baked,12));
  assert.ok([...f.media.renderCache.entries.values()].every(entry=>entry.leases===0));
});

test('a delayed combined mux may split, a true stall retains the verified route for retry, neither redraws',async t=>{
  const f=await fixture(t,30,302);await f.prepare();
  const run=f.media.processInternal.bind(f.media),commands=[];
  let late=true,attempts=0;
  f.media.processInternal=async(args,options)=>{
    commands.push(args);
    if(args.includes('pair.txt')){
      attempts++;
      await fs.writeFile(path.join(options.cwd,'final.mp4'),'interrupted');
      await fs.writeFile(path.join(options.cwd,'final-danmaku.mp4'),'interrupted');
      throw Object.assign(Error('watchdog interrupted mux'),{code:'MEDIA_STALLED',lateDeadline:late});
    }
    return run(args,options);
  };
  const recovered=await f.finish(await f.queue());
  assert.equal(attempts,1);assert.equal(recovered.performance.combinedFallback,true);
  assert.equal(recovered.renderedVideoSeconds,0);assert.ok(recovered.reusedVideoSeconds>=302);
  assert.ok(packets(recovered.baked).length>=302*30);
  late=false;
  const job=await f.queue();await f.work();
  const failed=f.store.get('SELECT status,error,data FROM jobs WHERE id=?',job.id);
  assert.equal(attempts,2);assert.equal(failed.status,'failed');assert.match(failed.error,/watchdog/);
  const data=JSON.parse(failed.data);
  assert.equal(data.preparationFallback,undefined);assert.equal(data.processingRecovery.route,'prepared-v9');
  await f.media.retryExport(job.id);
  const retry=await f.finish(job);
  assert.equal(retry.renderedVideoSeconds,0);assert.equal(retry.reusedVideoSeconds,recovered.reusedVideoSeconds);
  assert.ok(!commands.some(args=>args.includes('-frames:v')));
  for(const key of ['clean','baked']){
    assert.ok(packets(recovered[key]).join()===packets(retry[key]).join());
    assert.ok(audioPackets(recovered[key])===audioPackets(retry[key]));
  }
});

test('a reordered repair retains a final one-frame GOP and preserves every packet after the edited interval',async t=>{
  const f=await fixture(t,60,32,false),{renderer}=f.media;
  const describe=()=>renderer.describe(f.id,f.store.edit(f.id));
  const before=await describe(),block={...before.blocks[0],endMs:24017};
  const donor=await renderer.acquire(before,block);
  let original;
  try{original=packets(donor.file);}
  finally{await donor.release();}
  assert.equal(original.length,1441);
  f.edit({customMessages:[{...manual,time:5}]});
  const updated=await renderer.acquire(await describe(),block);
  try{
    assert.ok(updated.patch);
    const changed=packets(updated.file);
    assert.equal(changed.length,original.length);
    assert.ok(changed.some((v,i)=>v!==original[i]));
    assert.deepEqual(changed.slice(14*60),original.slice(14*60));
    assert.equal((await f.media.probe(updated.file)).bFrames,1);
    run(ffmpeg,'-xerror','-i',updated.file,'-f','null','-');
  }finally{await updated.release();}
});

test('a single edited minute still uses its local repair without another unchanged block to trigger reuse',async t=>{
  const f=await fixture(t,60,65);
  await f.prepare();
  const message=f.store.messages(f.id)[0];
  f.edit({messageEdits:{[message.id]:{user:'u',text:'LOCAL EDIT'}}});
  const job=await f.media.enqueue(f.id,{mode:'danmaku',scope:'clips',ranges:[{start:0,end:60}],exportDirectory:f.store.defaultExportRoot});
  const result=await f.finish(job);
  assert.equal(result.renderedVideoSeconds,8);
  assert.equal(result.reusedVideoSeconds,52);
  assert.equal(result.performance.patchCount,1);
  assert.equal(packets(result.baked).length,3600);
  assert.equal(visible(result.baked,22.5),true);
});
