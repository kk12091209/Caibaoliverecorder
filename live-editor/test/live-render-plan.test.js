import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { RenderPipeline, renderBlocks, hashRender } from '../server/render-plan.js';
import { exportPictureSize } from '../server/export-plan.js';
import { liveRenderBlocks, blockLinkmicEvents, liveMetadataReady, liveLayoutWithinBudget } from '../server/render-live-state.js';
import { transportFixture, flvTag } from './helpers/source-stream-fixture.js';
import { normalizedDanmakuStyle } from '../shared/danmaku-style.js';
import { ChatRuleIndex } from '../server/chat-rules.js';
import { RenderCache } from '../server/render-cache.js';
import { minimalMp4 } from './helpers/mp4-fixture.js';

const hardware={id:'h264_videotoolbox',hardware:true,args:['-allow_sw','0','-q:v','65']};
async function fixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bili-live-render-'));
  const f=await transportFixture(root,{seconds:250,start:0,videoBytes:40,live:true});
  const {store,source}=f;await fs.writeFile(source.xml,'<i>');
  f.events=[];store.chatRules=new ChatRuleIndex(store);
  const index=async()=>{const s=store.get('SELECT pos FROM sources WHERE id=?',source.id);store.setting('linkmic-index:'+source.id,{mode:'original',pos:s.pos});};
  store.linkmic={tick:index,ensure:index,events:()=>f.events};await index();
  f.cache=new Map();f.renders=0;f.held=0;
  const lease=(key,spec)=>({key,spec,bytes:100,release(){f.held--;}});
  const cache={revision:0,async acquire(spec){const key=hashRender(spec);if(!f.cache.has(key))return null;f.held++;return lease(key,spec);},async build(spec,render,options){await render('unused');const verified=await options.verifySource();if(verified!==true)throw Object.assign(new Error('not verified'),{code:verified?.pending?'PREP_PENDING':'PREP_STALE'});const key=hashRender(spec);f.cache.set(key,spec);cache.revision++;f.held++;return lease(key,spec);}};
  f.media={store,renderCache:cache,fonts:{selected:()=>null},idlePolicy:{threads:2,choose:async()=>({concurrency:2})},
    probeSource:async(_source,_from,options)=>{if(options?.live)assert.equal(options.fresh,true);return {width:320,height:180,fps:30,codec:'h264'};},
    assertFullReady(session,sources){if(session.status!=='finished'||sources.some(s=>s.closed!==2))throw new Error('wait for recording');}};
  f.renderer=new RenderPipeline(f.media,()=>'',{blockSeconds:60});f.renderer.encoder=async()=>hardware;
  f.renderer.renderVideo=async(...args)=>{f.renders++;await f.onRender?.(...args);};
  f.comment=(id,time,text='hello')=>store.run('INSERT INTO danmaku VALUES(?,?,?,?,?,?,?,?)',id,f.session.id,source.id,time,'viewer',text,'d','16777215');
  t.after(async()=>{await f.media.renderCache.close?.();assert.equal(f.held,0);store.chatRules.close();f.ingest.stop();store.close();await fs.rm(root,{recursive:true,force:true});});
  return f;
}
async function plan(f,live=true){return f.renderer.describe(f.session.id,f.store.edit(f.session.id),null,live?{live:{tailSeconds:90}}:{});}
async function finish(f){f.store.run('UPDATE sources SET closed=1 WHERE id=?',f.source.id);await f.ingest.tick();f.store.run("UPDATE sessions SET status='finished' WHERE id=?",f.session.id);}

async function pendingFixture(t) {
  const f=await fixture(t);
  f.media.renderCache=new RenderCache(f.store.root,{minFreeBytes:0});
  f.renderer.renderVideo=async(_plan,_source,_from,_to,file)=>{f.renders++;await fs.writeFile(file,minimalMp4);await f.onRender?.();};
  f.onRender=()=>{f.onRender=null;f.store.setting('linkmic-index:'+f.source.id,{mode:'original',pos:0});};
  const result=await f.renderer.prepareNext(f.session.id,{live:true});
  assert.equal(result.waiting,'metadata');assert.equal(f.renders,1);assert.equal(f.media.renderCache.pending.size,1);
  assert.equal(await f.media.renderCache.hasReady(f.session.id),false);
  return f;
}

test('a completed block survives temporary metadata lag and is published without another render',async t=>{
  const f=await pendingFixture(t);await f.store.linkmic.ensure();
  const result=await f.renderer.prepareNext(f.session.id,{live:true});
  assert.equal(result.preparedSeconds,60);assert.equal(f.renders,1);assert.equal(f.media.renderCache.pending.size,0);
  assert.equal(await f.media.renderCache.hasReady(f.session.id),true);
});

test('late comments and style edits while metadata is pending discard the old pixels',async t=>{
  for(const change of ['comment','style']){
    const f=await pendingFixture(t);await f.store.linkmic.ensure();
    if(change==='comment')f.comment('pending-late',20);else f.store.setting('danmaku-style',normalizedDanmakuStyle({size:1.5,opacity:100}));
    const result=await f.renderer.prepareNext(f.session.id,{live:true});
    assert.equal(result.preparedSeconds,60);assert.equal(f.renders,2);assert.equal(f.media.renderCache.pending.size,0);
  }
});

test('recording completion can verify the same pending block without rerendering it',async t=>{
  const f=await pendingFixture(t);await finish(f);f.media.idlePolicy={threads:2,choose:async()=>({concurrency:1,reason:'last-block'})};
  const result=await f.renderer.prepareNext(f.session.id);
  assert.equal(result.preparedSeconds,60);assert.equal(f.renders,1);assert.equal(f.media.renderCache.pending.size,0);
});

test('live selection only accepts full sealed blocks behind the tail and distinguishes index/codec waits',async()=>{
  const source={id:'a',start:0,duration:219},blocks=renderBlocks([source]);
  assert.deepEqual((await liveRenderBlocks([source],blocks,{rangeStatus:()=>({ready:true,codecStable:true})})).blocks.map(b=>b.startMs),[0,60000]);
  assert.equal((await liveRenderBlocks([source],blocks,{rangeStatus:()=>({ready:false,codecStable:true})})).waiting,'metadata');
  assert.equal((await liveRenderBlocks([source],blocks,{rangeStatus:()=>({ready:false,codecStable:false})})).waiting,'codec');
  assert.equal((await liveRenderBlocks([source],blocks,{tailSeconds:300,rangeStatus:()=>assert.fail()})).blocks.length,0);
});

test('live runs one full block, remains unfinished at the tail, and closed export reuses the same specifications',async t=>{
  const f=await fixture(t);const a=await f.renderer.prepareNext(f.session.id,{live:{tailSeconds:90}});
  assert.equal(f.renders,1);assert.equal(a.live,true);assert.equal(a.done,false);assert.equal(a.preparedSeconds,60);
  assert.deepEqual([a.completedSeconds,a.pendingSeconds],[60,60]);
  const b=await f.renderer.prepareNext(f.session.id,{live:{tailSeconds:90}});
  assert.equal(f.renders,2);assert.equal(b.preparedSeconds,120);assert.equal(b.waiting,'tail');assert.equal(b.nextEligibleAt,270);assert.ok(b.retryAfterMs>=20000&&b.retryAfterMs<=22000);
  const c=await f.renderer.prepareNext(f.session.id,{live:{tailSeconds:90}});assert.equal(f.renders,2);assert.equal(c.preparedSeconds,120);
  assert.deepEqual([b.completedSeconds,b.pendingSeconds,c.completedSeconds,c.pendingSeconds],[60,0,0,0]);
  await assert.rejects(plan(f,false),/wait for recording/);
  const previous=[...f.cache.keys()];await finish(f);const final=await plan(f,false);
  for(let i=0;i<2;i++)assert.equal(hashRender(await f.renderer.spec(final,final.blocks[i])),previous[i]);
});

test('live selected preparation waits for the selected tail without warming earlier unselected blocks',async t=>{
  const f=await fixture(t),ranges=[{start:67,end:73},{start:193,end:203}];
  const result=await f.renderer.prepareNext(f.session.id,{live:{tailSeconds:90},ranges});
  assert.equal(result.done,false);assert.equal(result.waiting,'tail');
  assert.equal(result.preparedSeconds,60);assert.equal(result.totalSeconds,120);
  assert.equal(result.pendingSeconds,0,'the unselected hour and unstable tail do not contribute');
  assert.deepEqual([...f.cache.values()].map(spec=>spec.startMs),[60000]);
  await finish(f);
  f.media.idlePolicy.choose=async()=>({concurrency:1,reason:'last-block'});
  const ready=await f.renderer.prepareNext(f.session.id,{ranges});
  assert.equal(ready.done,true);assert.equal(ready.preparedSeconds,120);
  assert.deepEqual([...f.cache.values()].map(spec=>spec.startMs),[60000,180000]);
  const all=await plan(f,false);
  for(const spec of f.cache.values())assert.deepEqual(spec,await f.renderer.spec(all,all.blocks.find(b=>b.startMs===spec.startMs)));
});

test('future link-mic end extension preserves old blocks while nickname and avatar changes invalidate them',async t=>{
  const f=await fixture(t),source=f.source.id;
  f.events=[{source,time:1,end:130,participants:[{name:'before',id:'1',avatar:'a'.repeat(64),audioOnly:true}]}];
  const first=await plan(f),before=await f.renderer.spec(first,first.blocks[0]);
  f.events[0]={...f.events[0],end:200};const extended=await plan(f);
  assert.deepEqual(await f.renderer.spec(extended,extended.blocks[0]),before);
  f.events[0]={...f.events[0],participants:[{...f.events[0].participants[0],name:'after'}]};const renamed=await plan(f);
  assert.notEqual((await f.renderer.spec(renamed,renamed.blocks[0])).assHash,before.assHash);
  f.events[0].participants[0].avatar='b'.repeat(64);const avatar=await plan(f);
  assert.notEqual((await f.renderer.spec(avatar,avatar.blocks[0])).assHash,(await f.renderer.spec(renamed,renamed.blocks[0])).assHash);
  assert.deepEqual(blockLinkmicEvents([{source,time:-2,end:200,participants:[{name:'x'}]}],source,0,60).map(e=>[e.time,e.end]),[[0,60]]);
});

test('small square sources use the portrait radio canvas only for confirmed selected pictures',()=>{
  const video={width:256,height:256,fps:15},native={width:256,height:256},portrait={width:720,height:1280};
  const sources=[{id:'square',start:0,duration:12}];
  const person={id:'guest',position:1,audioOnly:true};
  const stage={source:'square',time:.041,end:12,mode:'radio',layout:'douyin-radio',participants:[person]};
  assert.deepEqual(exportPictureSize(video,sources,[stage]),portrait);
  const earlyRoster={...stage,time:0,end:.041,layout:undefined};
  assert.deepEqual(exportPictureSize(video,sources,[earlyRoster,stage]),portrait);
  assert.deepEqual(exportPictureSize(video,sources,[earlyRoster]),native);
  assert.deepEqual(exportPictureSize(video,sources,[{...earlyRoster,end:.2},{...stage,time:.2}]),native);
  assert.deepEqual(exportPictureSize(video,sources,[{...earlyRoster,participants:[{...person,audioOnly:false}]},stage]),native);
  assert.deepEqual(exportPictureSize(video,sources,[{...earlyRoster,mode:'video'},stage]),native);
  assert.deepEqual(exportPictureSize(video,sources,[{...stage,layout:undefined}]),native,'room identity cannot prove a native video is a placeholder');
  assert.deepEqual(exportPictureSize(video,sources,[{...stage,layout:undefined,syntheticRadioVideo:true}]),portrait);
  const partlyRadio=[{...stage,end:5},{...stage,time:7}];
  assert.deepEqual(exportPictureSize(video,sources,partlyRadio),native,'unknown or real pictures inside the output keep their original canvas');
  assert.deepEqual(exportPictureSize(video,sources,partlyRadio,[{start:7,end:11}]),portrait);
  assert.deepEqual(exportPictureSize(video,sources,[{...stage,end:5},{...stage,time:5,mode:'video'}]),native);
  assert.deepEqual(exportPictureSize({width:1920,height:1080},sources,[stage]),{width:1920,height:1080});
});

test('a roster identity, seat move or mute at the same count changes only the affected block signature',async t=>{
  const f=await fixture(t),source=f.source.id;
  const unchanged={source,time:0,end:60,mode:'radio',layout:'douyin-radio',seatCount:8,
    participants:[{id:'one',position:1,audioOnly:true}]};
  const event={...unchanged,time:60,end:120};
  f.events=[unchanged,event];
  const initial=await plan(f),original=await Promise.all(initial.blocks.map(block=>f.renderer.spec(initial,block)));
  for(const changes of [{id:'two'},{position:2},{muted:true},{speaking:true},{avatar:'f'.repeat(64)}]){
    f.events[1]={...event,participants:[{...event.participants[0],...changes}]};
    const candidate=await plan(f),updated=await Promise.all(candidate.blocks.map(block=>f.renderer.spec(candidate,block)));
    assert.deepEqual(original[0],updated[0]);
    assert.notEqual(original[1].assHash,updated[1].assHash);
  }
});

test('late comments at a block boundary invalidate every affected canonical block',async t=>{
  const f=await fixture(t),before=await plan(f),keys=await Promise.all(before.blocks.map(b=>f.renderer.spec(before,b)));
  f.comment('late',58.5);const after=await plan(f),changed=await Promise.all(after.blocks.map(b=>f.renderer.spec(after,b)));
  assert.notEqual(changed[0].assHash,keys[0].assHash);assert.notEqual(changed[1].assHash,keys[1].assHash);
  f.comment('future',200);const future=await plan(f);
  assert.deepEqual(await Promise.all(future.blocks.map(b=>f.renderer.spec(future,b))),changed);
});

test('repeat-policy reason changes with unchanged filter row counts cannot reuse an old layout',async t=>{
  const f=await fixture(t);f.comment('old',30);
  f.store.run("INSERT INTO danmaku_filters VALUES(?,'lottery')",'old');const before=await plan(f);
  assert.equal(before.layout.length,1);
  f.store.run("UPDATE danmaku_filters SET reason='repeat' WHERE message=?",'old');const after=await plan(f);
  assert.equal(after.layout.length,0);
});

test('late comment or style changes during encoding reject publication instead of caching stale pixels',async t=>{
  for(const change of ['comment','style']){
    const f=await fixture(t);f.onRender=()=>{if(change==='comment')f.comment('during',20);else f.store.setting('danmaku-style',normalizedDanmakuStyle({size:1.5,opacity:100}));};
    const result=await f.renderer.prepareNext(f.session.id,{live:{tailSeconds:90}});
    assert.equal(result.waiting,'metadata');assert.equal(result.done,false);assert.equal(f.cache.size,0);assert.equal(f.held,0);
  }
});

test('editing existing text during final signature verification cannot publish stale pixels',async t=>{
  const f=await fixture(t);f.comment('edited',20);let mutate=false;
  f.onRender=()=>{mutate=true;};const spec=f.renderer.spec.bind(f.renderer);
  f.renderer.spec=async(...args)=>{const result=await spec(...args);if(mutate){mutate=false;f.store.run("UPDATE danmaku SET text='验证期间改动' WHERE id='edited'");}return result;};
  const result=await f.renderer.prepareNext(f.session.id,{live:true});
  assert.equal(result.waiting,'metadata');assert.equal(f.cache.size,0);
});

test('filtering only future comments during final verification preserves the completed old block',async t=>{
  const f=await fixture(t);f.comment('future-flag',200);let mutate=false;
  f.onRender=()=>{mutate=true;};const spec=f.renderer.spec.bind(f.renderer);
  f.renderer.spec=async(...args)=>{const result=await spec(...args);if(mutate){mutate=false;f.store.run("INSERT INTO danmaku_filters VALUES('future-flag','repeat')");}return result;};
  const result=await f.renderer.prepareNext(f.session.id,{live:true});
  assert.equal(result.preparedSeconds,60);assert.equal(f.cache.size,1);assert.equal(f.renders,1);
});

test('no hardware, unfinished XML, lagging linkmic and multiple codec epochs wait without rendering',async t=>{
  const f=await fixture(t);f.renderer.encoder=async()=>({id:'libx264',hardware:false});
  assert.equal((await f.renderer.prepareNext(f.session.id,{live:true})).waiting,'codec');assert.equal(f.renders,0);
  f.renderer.encoder=async()=>hardware;await f.store.linkmic.ensure();
  await fs.appendFile(f.source.xml,'<d p="20,1,25,16777215">pending</d>');
  assert.equal(await liveMetadataReady(f.store,f.store.sources(f.session.id)),false);
  await f.ingest.readDanmaku(f.store.sources(f.session.id)[0]);assert.equal(await liveMetadataReady(f.store,f.store.sources(f.session.id)),true);
  f.store.run("UPDATE sources SET xml='' WHERE id=?",f.source.id);
  assert.equal(await liveMetadataReady(f.store,f.store.sources(f.session.id)),true);
  f.store.setting('linkmic-index:'+f.source.id,{mode:'original',pos:0});assert.equal(await liveMetadataReady(f.store,f.store.sources(f.session.id)),false);
  const next=flvTag(9,250000,24,{header:true});next[16]^=1;
  await fs.appendFile(f.file,Buffer.concat([next,flvTag(9,250000,40,{key:true}),flvTag(9,251000,40,{key:true})]));await f.ingest.tick();
  assert.equal((await f.renderer.prepareNext(f.session.id,{live:true})).waiting,'codec');assert.equal(f.renders,0);
});


test('new future media and comments do not discard an in-flight old block or rescan all ready block specifications',async t=>{
  const f=await fixture(t),spec=f.renderer.spec.bind(f.renderer);let specs=0;
  f.renderer.spec=async(...args)=>{specs++;return spec(...args);};
  f.onRender=async()=>{
    f.onRender=null;f.comment('future',200);
    await fs.appendFile(f.file,Buffer.concat([flvTag(9,250000,40,{key:true}),flvTag(9,251000,40,{key:true})]));await f.ingest.tick();
  };
  const first=await f.renderer.prepareNext(f.session.id,{live:true});assert.equal(first.preparedSeconds,60);assert.equal(f.cache.size,1);
  await f.renderer.prepareNext(f.session.id,{live:true});assert.equal(f.renders,2);
  const before=specs;f.comment('later',220);
  const waiting=await f.renderer.prepareNext(f.session.id,{live:true});assert.equal(waiting.waiting,'tail');assert.equal(specs,before);assert.equal(f.renders,2);
});

test('live cancellation releases operation tracking without publishing a partial result',async t=>{
  const f=await fixture(t),controller=new AbortController();f.onRender=()=>controller.abort();
  await assert.rejects(f.renderer.prepareNext(f.session.id,{live:true,signal:controller.signal}),{code:'PREP_CANCELLED'});
  assert.equal(f.cache.size,0);assert.equal(f.renderer.operations.size,0);assert.equal(f.held,0);
});

test('large layouts defer before probing or sorting while preserving every row and the complete post-record path',async t=>{
  for(const kind of ['comments','linkmic','radio']) {
    const f=await fixture(t),limit=kind==='comments'?50000:10000;
    const table=kind==='radio'?'radio_rosters':'linkmic_frames';
    const add=i=>kind==='comments'?f.comment('large-'+i,i/50,'message '+i):
      f.store.run(`INSERT INTO ${table}(source,time,end,data) VALUES(?,?,?,?)`,f.source.id,i,i+1,'{}');
    f.store.transaction(()=>{for(let i=0;i<limit;i++)add(i);});
    assert.equal(liveLayoutWithinBudget(f.store,f.session.id),true);
    add(limit);assert.equal(liveLayoutWithinBudget(f.store,f.session.id),false);
    const probe=f.media.probeSource;let layoutCalls=0;
    f.media.probeSource=()=>assert.fail('a deferred live layout must not start media probing');
    f.renderer.layout=async()=>{layoutCalls++;return [];};
    const result=await f.renderer.prepareNext(f.session.id,{live:true});
    assert.equal(result.waiting,'layout-budget');assert.equal(result.retryAfterMs,30000);
    assert.equal(layoutCalls,0);assert.equal(f.renders,0);
    const count=kind==='comments'?f.store.get('SELECT COUNT(*) AS count FROM danmaku WHERE session=?',f.session.id).count:
      f.store.get(`SELECT COUNT(*) AS count FROM ${table} WHERE source=?`,f.source.id).count;
    assert.equal(count,limit+1,'no comments or link-mic data are discarded by the live limit');
    f.media.probeSource=probe;await finish(f);await plan(f,false);
    assert.equal(layoutCalls,1,'finished material still takes the unrestricted canonical layout path');
  }
});

test('a live gift changing on a minute boundary invalidates both visible blocks but no quiet neighbor',async t=>{
  const f=await fixture(t),id=f.session.id;
  const {DEFAULT_GIFT_STYLE}=await import('../shared/gifts.js');
  const {saveGift,giftFromXml}=await import('../server/gifts.js');
  f.store.setting('gift-style',{...DEFAULT_GIFT_STYLE,export:true});
  const event=(time,n)=>giftFromXml('gift',{ts:String(time),giftname:'花束',user:'观众',giftcount:'1',platform:'douyin'},f.source,n);
  const key=async(plan,n)=>hashRender(await f.renderer.spec(plan,plan.blocks[n]));
  const p0=await plan(f);
  const initial=await Promise.all([key(p0,0),key(p0,1)]);
  saveGift(f.store,event(59.8,1));
  const p1=await plan(f);
  assert.notEqual(await key(p1,0),initial[0]);assert.notEqual(await key(p1,1),initial[1]);
  await f.renderer.prepareNext(id,{live:true});
  await f.renderer.prepareNext(id,{live:true});
  assert.equal(f.renders,2);
  saveGift(f.store,event(212,2));
  const before=f.renders;
  await f.renderer.prepareNext(id,{live:true});assert.equal(f.renders,before);
  await finish(f);
  const sealed=await plan(f,false);
  for(const n of [0,1])assert.equal(await key(p1,n),await key(sealed,n),'stable clock and local gift appearance match the finished session');
  const quiet=await key(sealed,2);
  f.store.run("UPDATE gift_events SET name='换了文字' WHERE session=? AND time<60",id);
  const edited=await plan(f,false);
  assert.equal(await key(edited,2),quiet);
  for(const n of [0,1])assert.notEqual(await key(edited,n),await key(sealed,n));
});

const paced=(readRate=1,mode='software')=>({tailSeconds:90,pace:{mode,readRate,maxPixels:1280*720}});
const software={id:'libx264',hardware:false,threads:2,label:'CPU 编码'};
async function pacedFixture(t) {
  const f=await fixture(t);
  f.media.renderCache=new RenderCache(f.store.root,{minFreeBytes:0});
  f.renderer.encoder=async()=>software;
  f.renderer.renderVideo=async(_plan,_source,_from,_to,file)=>{
    f.renders++;await fs.writeFile(file,minimalMp4);await f.onRender?.();
  };
  return f;
}

test('the measured pace selects bounded blocks and can never switch to an unapproved encoder or oversized picture',async t=>{
  const f=await fixture(t),id=f.session.id;
  f.renderer.encoder=async()=>software;
  const live=paced();
  const p=await f.renderer.describe(id,f.store.edit(id),null,{live});
  assert.equal(p.blocks[0].endMs,12000);assert.equal(p.blocks.at(-1).endMs,156000);
  const faster=await f.renderer.describe(id,f.store.edit(id),null,{live:paced(2.5)});
  assert.equal(faster.blocks[0].endMs,30000);assert.equal(p.profileHash,faster.profileHash);
  const boost=await f.renderer.describe(id,f.store.edit(id),null,{live:{...paced(3.25),catchUp:true}});
  assert.equal(boost.profileHash,p.profileHash);assert.equal(boost.blocks[0].endMs,30000);
  for(const invalid of [true,paced(0),paced(-1),paced(3),{...paced(3.26),catchUp:true},{...paced(3),catchUp:1},paced(1,'hardware'),{pace:{mode:'software',readRate:1}}]){
    assert.equal((await f.renderer.prepareNext(id,{live:invalid})).waiting,'codec');
  }
  f.media.idlePolicy.threads=4;
  assert.equal((await f.renderer.prepareNext(id,{live})).waiting,'codec');
  f.media.idlePolicy.threads=2;
  f.media.probeSource=async()=>({width:1920,height:1080,fps:30,codec:'h264'});
  assert.equal((await f.renderer.prepareNext(id,{live})).waiting,'picture-budget');
  f.renderer.encoder=async()=>hardware;
  assert.equal((await f.renderer.prepareNext(id,{live})).waiting,'codec');
  assert.equal(f.renders,0);
});

test('after a live interruption both a cold cache reload and a finished export find the previous 12-second checkpoints',async t=>{
  const f=await pacedFixture(t),id=f.session.id,live=paced();
  for(let n=1;n<=3;n++){
    const status=await f.renderer.prepareNext(id,{live});
    assert.equal(status.preparedSeconds,n*12);assert.equal(status.done,false);
  }
  const abort=new AbortController();f.onRender=()=>abort.abort();
  await assert.rejects(f.renderer.prepareNext(id,{live,signal:abort.signal}),{code:'PREP_CANCELLED'});
  assert.equal(f.media.renderCache.entries.size,3);
  await f.media.renderCache.close();await finish(f);
  f.media.renderCache=new RenderCache(f.store.root,{minFreeBytes:0});
  const final=await plan(f,false);
  assert.deepEqual(final.blocks.slice(0,6).map(b=>b.endMs),[12000,24000,36000,48000,60000,120000]);
  const leases=[];
  try{
    const parts=await f.renderer.foregroundParts(final,[{source:final.sources[0],from:0,to:120}],leases);
    assert.equal(leases.length,3);assert.deepEqual(parts.filter(p=>p.cached).map(p=>p.to),[12,24,36]);
    assert.equal(parts.reduce((s,p)=>s+p.to-p.from,0),120);
  }finally{for(const lease of leases)await lease.release();}
  const selected=await f.renderer.describe(id,f.store.edit(id),null,{ranges:[{start:13,end:14}]});
  assert.deepEqual(selected.blocks.map(b=>b.startMs),[12000]);
  const withHardware=await f.renderer.describe(id,f.store.edit(id),hardware);
  assert.equal(withHardware.blocks[0].endMs,60000);
});

test('short checkpoints change only where a late comment is visible and a source change cannot publish new pixels',async t=>{
  const f=await pacedFixture(t),id=f.session.id,live=paced();
  for(let i=0;i<4;i++)await f.renderer.prepareNext(id,{live});
  const initial=[...f.media.renderCache.entries.values()];assert.equal(initial.length,4);
  f.comment('near-boundary',11.5);
  const first=await f.renderer.prepareNext(id,{live});assert.equal(first.preparedSeconds,36);
  const second=await f.renderer.prepareNext(id,{live});assert.equal(second.preparedSeconds,48);
  const added=[...f.media.renderCache.entries.values()].slice(4);
  assert.deepEqual(added.map(e=>e.spec.startMs),[0,12000]);
  const part=f.store.get('SELECT path FROM chunks WHERE source=? AND start>=50 ORDER BY seq LIMIT 1',f.source.id);
  const data=await fs.readFile(part.path);data[18]^=1;await fs.writeFile(part.path,data);
  const stale=await f.renderer.prepareNext(id,{live});assert.equal(stale.waiting,'codec');
  assert.equal(f.media.renderCache.entries.size,6);
});

test('a growing live inventory audits one earlier range and does not reread all old files on each append',async t=>{
  const f=await pacedFixture(t),id=f.session.id,live=paced(),ranges=[{start:0,end:60}];
  const fingerprint=f.renderer.sourceFingerprint.bind(f.renderer);let calls=[];
  f.renderer.sourceFingerprint=async(source,from,to,...args)=>{calls.push([from,to]);return fingerprint(source,from,to,...args);};
  for(let n=0;n<5;n++){
    calls=[];await f.renderer.prepareNext(id,{live,ranges});
    assert.ok(calls.length<=4);assert.ok(calls.every(([a,b])=>b-a<=12));
  }
  const next=flvTag(9,251000,40,{key:true});await fs.appendFile(f.file,next);await f.ingest.tick();
  f.comment('later-append',249);
  const checked=new Set();
  for(let n=0;n<10;n++){
    calls=[];const result=await f.renderer.prepareNext(id,{live,ranges});
    assert.equal(result.preparedSeconds,60);assert.equal(result.done,false);
    assert.equal(calls.length,1);checked.add(calls[0][0]);
  }
  assert.equal(checked.size,5);assert.equal(f.renders,5);
  const first=[...f.media.renderCache.entries.values()][0];
  await fs.appendFile(first.file,'tamper');
  for(let n=0;n<5&&f.renders===5;n++)await f.renderer.prepareNext(id,{live,ranges});
  assert.equal(f.renders,6,'released files are periodically rechecked');
});

test('a busy chat can finish an observed watermark on the regular ingestion loop, including UTF-8 retracts',async t=>{
  const f=await fixture(t),sources=f.store.sources(f.session.id);
  await fs.appendFile(f.source.xml,'<d p="45,1,25,16777215">测试跨帧</d>');
  assert.equal(await liveMetadataReady(f.store,sources),false);
  f.ingest.start();
  assert.equal(await liveMetadataReady(f.store,sources),true);
  assert.equal(f.store.get('SELECT text FROM danmaku WHERE session=?',f.session.id).text,'测试跨帧');
  f.ingest.stop();
  await fs.appendFile(f.source.xml,'<sc_retract id="x" ts="201"/>');
  assert.equal(await liveMetadataReady(f.store,sources),false);
});

test('a higher-resolution source after reconnect cannot start a paced decoder using the earlier source size',async t=>{
  const f=await fixture(t);
  f.media.probeSource=async()=>({width:3840,height:2160,fps:60});
  const first={id:'first'},next={id:'after-reconnect'};
  const plan={live:paced(),sources:[first,next],info:{width:320,height:180,fps:30},profile:{width:320,height:180,fps:60}};
  await assert.rejects(f.renderer.renderSequence(plan,next,[{from:0,to:12}]),{code:'PREP_PICTURE_BUDGET'});
});

test('a saved edit rechecks changed live pixels and one audit, not every previous chunk on disk',async t=>{
  const f=await pacedFixture(t),id=f.session.id,live=paced(),ranges=[{start:0,end:72}];
  for(let i=0;i<6;i++)await f.renderer.prepareNext(id,{live,ranges});
  assert.equal(f.renders,6);
  const check=f.renderer.sourceFingerprint.bind(f.renderer),reads=new Set();
  f.media.idlePolicy.reset=key=>assert.equal(key,id);
  f.renderer.sourceFingerprint=async(s,from,...rest)=>{reads.add(from);return check(s,from,...rest);};
  f.store.saveEdit(id,{...f.store.edit(id),customMessages:[
    {id:'custom-00000000-0000-4000-8000-000000000111',time:38,text:'只改这里',user:'测试'}]});
  f.renderer.invalidate(id,{keepLayout:true});
  const result=await f.renderer.prepareNext(id,{live,ranges});
  assert.equal(result.preparedSeconds,72);assert.equal(f.renders,7);
  assert.ok(reads.has(36)&&reads.size<=2,JSON.stringify([...reads]));
  f.renderer.invalidate(id);assert.equal(f.renderer.preparationPlans.has(id),false);
});

test('hardware thermal transitions share the same verified 30-second cache grid before and after close',async t=>{
  const f=await pacedFixture(t),id=f.session.id;
  f.renderer.encoder=async()=>hardware;
  const cooler={tailSeconds:90,blockSeconds:30},warmer={...cooler,...paced(4,'hardware')};
  const first=await f.renderer.prepareNext(id,{live:warmer});assert.equal(first.preparedSeconds,30);
  const next=await f.renderer.prepareNext(id,{live:cooler});assert.equal(next.preparedSeconds,60);
  assert.equal(f.renders,2);await finish(f);
  const sealed=await plan(f,false);assert.deepEqual(sealed.blocks.slice(0,3).map(b=>b.endMs),[30000,60000,120000]);
  for(const b of sealed.blocks.slice(0,2)){
    const lease=await f.media.renderCache.acquire(await f.renderer.spec(sealed,b));
    assert.ok(lease);lease.release();
  }
});

test('60 fps Mac preparation keeps the quality target and existing sessions retain their actual key interval',async t=>{
  const f=await pacedFixture(t),id=f.session.id;
  f.renderer.encoder=async()=>hardware;
  const describe=(recovery,pace=4,encoder=hardware,overrides={})=>f.renderer.describe(id,
    {...f.store.edit(id),...overrides,processingRecovery:recovery},encoder,
    {live:{...paced(pace,'hardware'),blockSeconds:30,...(pace>4?{catchUp:true}:{})}});
  const old=await describe({route:'prepared-v9'}),current=await describe();
  assert.equal(old.profile.gopFrames,undefined);
  assert.equal(current.profile.gopFrames,300);
  assert.notEqual(current.profileHash,old.profileHash);
  const args=[...old.profile.arguments];
  assert.equal(args[args.indexOf('-g')+1],'120');
  args[args.indexOf('-g')+1]='300';
  assert.deepEqual(current.profile.arguments,args);
  assert.equal(current.profile.arguments[current.profile.arguments.indexOf('-q:v')+1],'65');
  assert.equal(current.profile.arguments[current.profile.arguments.indexOf('-bf')+1],'0');
  for(const pace of [2,3,4,6])assert.equal((await describe(null,pace)).profileHash,current.profileHash);
  for(const id of ['h264_nvenc','h264_qsv','h264_amf']){
    const same=await describe(null,4,{...hardware,id});
    assert.equal(same.profile.gopFrames,undefined);
  }
  const custom=await describe(null,4,{...hardware,args:['-allow_sw','0','-q:v','60']});
  assert.equal(custom.profile.gopFrames,undefined);
  const clean=await describe(null,4,hardware,{mode:'clean'});
  assert.equal(clean.profile.gopFrames,undefined);
  const low=await describe(null,4,hardware,{danmakuStyle:{...current.profile.danmakuStyle,fps:30}});
  assert.equal(low.profile.fps,30);
  assert.equal(low.profile.gopFrames,undefined);
  const lease=await f.renderer.acquire(old,old.blocks[0]);lease.release();
  assert.equal((await describe()).profileHash,old.profileHash);
  assert.equal((await describe({route:'prepared-v9',gopFrames:300})).profileHash,current.profileHash);
  await finish(f);
  const closed=await plan(f,false);
  assert.equal(closed.profileHash,old.profileHash);
  assert.equal(closed.blocks[0].endMs,30000);
});

const douyinLayout = {main:{x:0,y:0,w:.75,h:1},camera:{x:.75,y:0,w:.25,h:.25}};
test('抖音中途出现独立摄像头，仅改变实际覆盖的缓存块，录中继续前进',async t=>{
  const f=await fixture(t),id=f.session.id;
  f.store.setting('douyin-session:'+id,{platform:'douyin',webRid:'42'});
  const args={live:{tailSeconds:90,blockSeconds:30}};
  const events=[];
  f.store.linkmic.cameraEvents=()=>structuredClone(events);
  const describe=()=>f.renderer.describe(id,f.store.edit(id),null,args);
  const original=await describe();
  const spec=(p,n)=>f.renderer.spec(p,p.blocks[n]);
  const a=await spec(original,0),b=await spec(original,1),c=await spec(original,2);
  assert.equal((await f.renderer.prepareNext(id,args)).preparedSeconds,30);
  events.push({source:f.source.id,time:60,end:90,layout:douyinLayout});
  const changed=await describe();
  assert.deepEqual(await spec(changed,0),a);
  assert.deepEqual(await spec(changed,1),b);
  assert.notDeepEqual(await spec(changed,2),c);
  assert.equal((await f.renderer.prepareNext(id,args)).preparedSeconds,60);
  const withCamera=await spec(changed,2);
  f.store.setting('recording-style',{cameraPosition:'top-right',cameraSize:30});
  const moved=await describe();
  assert.deepEqual(await spec(moved,0),a);
  assert.notDeepEqual(await spec(moved,2),withCamera);
  assert.equal(f.renders,2);
});

test('a first late camera layout outside an in-flight block cannot force it to render twice',async t=>{
  const f=await fixture(t),id=f.session.id;
  const events=[];
  f.store.linkmic.cameraEvents=()=>structuredClone(events);
  f.onRender=()=>{events.push({source:f.source.id,time:180,end:200,layout:douyinLayout});};
  const initial=await f.renderer.prepareNext(id,{live:{tailSeconds:90,blockSeconds:30}});
  assert.equal(initial.preparedSeconds,30);
  assert.equal(f.renders,1);
});
