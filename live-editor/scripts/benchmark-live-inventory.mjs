#!/usr/bin/env node
// Isolate planning and filesystem cost. Use actual sealed chunks and cache
// manifests, but no video codec. See benchmark-live-preparation.mjs for MP4s.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath,pathToFileURL} from 'node:url';

const {values}=parseArgs({options:{
  implementation:{type:'string',default:fileURLToPath(new URL('..',import.meta.url))},
  edit:{type:'boolean'},seconds:{type:'string',default:'7200'},step:{type:'string',default:'60'}
}});
const step=Number(values.step),seconds=Number(values.seconds),blocks=Math.floor((seconds-94)/step);
assert.ok([12,30,60].includes(step)&&Number.isInteger(seconds)&&seconds>=180&&seconds<=14400);
if(values.edit)assert.ok(blocks>=4,'require four or more sealed blocks for edit checks');
const load=name=>import(pathToFileURL(path.resolve(values.implementation,name+'.js')));
const [{RenderPipeline},{Store},{Ingestor,FLV_HEADER},{flvTag},{RenderCache},{minimalMp4}]=await Promise.all([
  'server/render-plan','server/store','server/ingest','test/helpers/source-stream-fixture','server/render-cache','test/helpers/mp4-fixture'
].map(load));
const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-inventory-')),file=path.join(root,'originals','test.flv');
const lstat=fs.lstat;
let store,ingest,cache;
try{
  store=new Store(root);
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,Buffer.concat([FLV_HEADER,flvTag(9,0,24,{header:true}),flvTag(8,0,8,{header:true})]));
  const {id}=store.createSession({status:'recording'}),source=store.addSource(id,file,0,'2026-12-01T00:00:00Z',false);
  ingest=new Ingestor(store);
  await fs.writeFile(source.xml,'<i>');
  store.linkmic={tick:async()=>{},events:()=>[],ensure:async()=>{}};
  cache=new RenderCache(root,{minFreeBytes:0});
  const media={store,renderCache:cache,fonts:{selected:()=>null},idlePolicy:{threads:2},
    probeSource:async()=>({width:720,height:1280,fps:30,codec:'h264'}),assertFullReady(){}};
  const renderer=new RenderPipeline(media,()=>'');
  const live=step===60?{tailSeconds:90}:{tailSeconds:90,pace:{mode:'software',readRate:step===12?1:2.5,maxPixels:1280*720}};
  renderer.encoder=async()=>step===60?{id:'h264_nvenc',hardware:true,args:[]}:{id:'libx264',threads:2,hardware:false};
  let renders=0,stats=0,seen=0,calls=0;
  renderer.renderVideo=async(_plan,_source,_from,_to,name)=>{renders++;await fs.writeFile(name,minimalMp4);};
  fs.lstat=async(...args)=>{stats++;return lstat(...args);};
  const fingerprint=renderer.sourceFingerprint.bind(renderer);
  renderer.sourceFingerprint=(...args)=>{calls++;return fingerprint(...args);};
  const metrics={seconds,step,blocks,elapsedMs:0,fileChecks:0,calls:0,samples:[]};
  for(let i=1;i<=blocks;i++){
    const until=i===blocks?seconds:i*step+94,data=[];
    for(let n=seen;n<until;n++)data.push(flvTag(9,n*1000,45,{key:n%2===0}),flvTag(8,n*1000,22));
    await fs.appendFile(file,Buffer.concat(data));
    for(let n=0;n<5;n++)await ingest.tick();
    store.transaction(()=>{
      for(let n=seen*3;n<until*3;n++)store.run('INSERT INTO danmaku VALUES(?,?,?,?,?,?,?,?)','m'+n,id,source.id,n/3+.1,'viewer','测试'+n,'d','16777215');
    });
    seen=until;
    const src=store.sources(id)[0];
    store.setting('linkmic-index:'+source.id,{mode:'original',pos:src.pos});
    assert.ok(!src.error&&src.duration>=i*step+90);
    stats=0;calls=0;
    const start=performance.now();
    const result=await renderer.prepareNext(id,{live});
    const ms=performance.now()-start;
    assert.equal(result.preparedSeconds,i*step);assert.equal(renders,i);assert.equal(result.done,false);
    metrics.elapsedMs+=ms;metrics.fileChecks+=stats;metrics.calls+=calls;
    if(i===1||i===blocks||i*step%1800===0){
      const row={i,ms:Math.round(ms),lstat:stats,calls};
      metrics.samples.push(row);console.error(JSON.stringify(row));
    }
  }
  fs.lstat=lstat;
  store.run('UPDATE sources SET closed=1 WHERE id=?',source.id);
  await ingest.tick();store.run("UPDATE sessions SET status='finished' WHERE id=?",id);
  assert.equal(store.sources(id)[0].closed,2);
  if(values.edit){
    // Reopen the on-disk cache without carrying over the growing inventory.
    await cache.close();media.renderCache=cache=new RenderCache(root,{minFreeBytes:0});
  }
  const finalRenderer=values.edit?new RenderPipeline(media,()=>''):renderer;
  finalRenderer.encoder=renderer.encoder;
  const closed=await finalRenderer.describe(id,store.edit(id),null,{});
  let verified=0;
  for(const block of closed.blocks.slice(0,blocks)){
    const item=await cache.acquire(await finalRenderer.spec(closed,block));
    assert.ok(item);item.release();verified+=(block.endMs-block.startMs)/1000;
  }
  assert.equal(verified,blocks*step);
  if(values.edit){
    const boundary=Math.min(3600,Math.floor(blocks/2)*step);
    const edits=[
      ['replace',{messageEdits:{['m'+(3*(boundary+1))]:{user:'viewer',text:'换一条'}},customMessages:[]},[boundary]],
      ['insert',{messageEdits:{},customMessages:[{id:'custom-00000000-0000-4000-8000-000000000111',
        time:boundary-1,text:'刚好跨过两块',user:'测试'}]},[boundary-step,boundary]]
    ];
    metrics.edits={};
    for(const [kind,change,expected] of edits){
      const snapshot=store.saveEdit(id,{...store.edit(id),...change});
      const plan=await finalRenderer.describe(id,snapshot,null,{}),missing=[];
      let retained=0;
      for(const block of plan.blocks.slice(0,blocks)){
        const item=await cache.acquire(await finalRenderer.spec(plan,block));
        if(!item){missing.push(block.startMs/1000);continue;}
        item.release();retained+=(block.endMs-block.startMs)/1000;
      }
      assert.deepEqual(missing,expected);
      assert.equal(retained,verified-expected.length*step);
      metrics.edits[kind]={retained,missing};
    }
  }
  const messages=store.get('SELECT count(*) n FROM danmaku').n;assert.equal(messages,seconds*3);
  console.log(JSON.stringify({...metrics,elapsedMs:Math.round(metrics.elapsedMs),messages,renders,verified}));
}finally{
  fs.lstat=lstat;await cache?.close();ingest?.stop();store?.close();
  await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});
}
