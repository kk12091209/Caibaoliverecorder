import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {RenderCache} from '../server/render-cache.js';
import {foregroundParts} from '../server/render-foreground.js';
import {renderBlocks,frameSpan} from '../server/render-timeline.js';
import {legacyAclWave,recoveryReceipts} from '../server/cache-integrity.js';
import {protectDataDirectory} from '../server/local-access.js';
import {cacheNotes} from '../server/export-cache-audit.js';
import {Store} from '../server/store.js';
import {minimalMp4} from './helpers/mp4-fixture.js';

const digest=b=>createHash('sha256').update(b).digest('hex');
const id='fixture-session',source={id:'fixture-source',start:0,duration:3810.252,closed:2};
const spec=({startMs=0,endMs=30000}={})=>({version:1,sessionId:id,sourceId:source.id,startMs,endMs,
  profileHash:'profile',sourceFingerprint:'material',assHash:'visible'});
const changed=async file=>{
  const mode=(await fs.stat(file)).mode&511;
  await fs.chmod(file,mode^128);await fs.chmod(file,mode);
};
async function setup(t){
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'cache-回归-'));
  const store=new Store(root);
  let cache=new RenderCache(root,{receipts:recoveryReceipts(store)});
  t.after(async()=>{await cache.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  return {root,store,get cache(){return cache;},
    async reopen(){
      await cache.close();cache=new RenderCache(root,{receipts:recoveryReceipts(store)});
      await cache.loadAll();
    },
    async create(s=spec()){
      const l=await cache.build(s,f=>fs.writeFile(f,minimalMp4));
      l.release();return l.file;
    }};
}
const checkOptions=()=>({available:()=>true,recover:async()=>{throw Error('Unexpected legacy audit');}});

test('cache integrity checks the video digest, retains receipts across open and refuses same-size damage',async t=>{
  const f=await setup(t),file=await f.create(),dir=path.dirname(file);
  const name=path.join(dir,'manifest.json'),manifest=JSON.parse(await fs.readFile(name));
  assert.equal(manifest.contentSha256,digest(minimalMp4));
  await delay(75);await changed(file);await f.reopen();
  const flags=checkOptions();
  assert.equal(await f.cache.acquire(spec(),{...flags,available:()=>false}),null);
  const l=await f.cache.acquire(spec(),flags);
  assert.ok(l);l.release();assert.equal(flags.recovered,'digest');
  await f.reopen();
  const persisted=await f.cache.acquire(spec());
  assert.ok(persisted);persisted.release();
  const bad=Buffer.from(minimalMp4);bad[bad.length-1]^=1;
  await fs.writeFile(file,bad);
  // Simulate a storage driver reporting the same write timestamp. None of
  // the content checksum, path, source ID or size have been changed in the receipt.
  const st=await fs.stat(file,{bigint:true});
  manifest.fileIdentity.mtimeNs=String(st.mtimeNs);
  await fs.writeFile(name,JSON.stringify(manifest));
  f.store.run("DELETE FROM settings WHERE key LIKE 'render-proof:%'");
  await f.reopen();
  const verify=checkOptions();
  assert.equal(await f.cache.acquire(spec(),verify),null);assert.equal(verify.reason,'digestMismatch');
  assert.deepEqual(await fs.readFile(file),bad);
});

test('old metadata needs a Windows-wide permission change, never a lone changed file',()=>{
  const old={ctimeNs:'100'},receipt={ctimeNs:'5000000000',mtimeNs:'200'};
  assert.equal(legacyAclWave(old,receipt,receipt,receipt,'win32'),true);
  assert.equal(legacyAclWave(old,receipt,receipt,receipt,'darwin'),false);
  assert.equal(legacyAclWave(old,receipt,old,receipt,'win32'),false);
  assert.equal(legacyAclWave(old,receipt,{...receipt,ctimeNs:'8000000000'},receipt,'win32'),false);
});

test('3810.252-second timeline keeps 3690 seconds after restart, recovers a metadata wave and isolates one bad block', {timeout:90000},async t=>{
  const f=await setup(t),files=[];
  for(const b of renderBlocks([source],30).filter(b=>b.endMs<=3690000))files.push(await f.create(spec(b)));
  const plan=async()=>{
    const cache=f.cache,op={},leases=[];
    const candidates=await cache.candidateBlocks(id,'profile');
    const blocks=renderBlocks([source],60,60,undefined,candidates);
    const parts=await foregroundParts({media:{renderCache:cache,exportContext:{getStore:()=>op}},spec:(_,b)=>spec(b)},
      {id,profile:{fps:60},fullExport:true,blocks},[{source,from:0,to:source.duration}],leases);
    for(const l of leases)l.release();
    const seconds=hit=>parts.filter(p=>Boolean(p.cached)===hit).reduce((sum,p)=>sum+frameSpan(p.from,p.to).duration,0);
    return {reused:seconds(true),draw:seconds(false),count:parts.filter(p=>!p.cached).length,audit:cacheNotes(op.cacheAudit).stats};
  };
  await f.reopen();
  const normal={reused:3690,draw:120.25,count:3,audit:{inventory:3690,missing:120.25}};
  assert.deepEqual(await plan(),normal);
  for(const file of files)await changed(file);
  await f.reopen();
  assert.deepEqual(await plan(),{...normal,audit:{...normal.audit,digest:3690}});
  await f.reopen();assert.deepEqual(await plan(),normal);
  await fs.truncate(files[7],1);
  const broken=await plan();
  assert.equal(broken.reused,3660);assert.equal(broken.draw,150.25);
  assert.equal(broken.count,4);assert.equal(broken.audit.invalid,30);
});

test('desktop permission check leaves an already private cache stable across two launches',async t=>{
  const f=await setup(t);
  await protectDataDirectory(f.root);
  const file=await f.create(), stat=()=>fs.stat(file,{bigint:true});
  const before=await stat();
  for(let i=0;i<2;i++){
    await delay(70);await protectDataDirectory(f.root);await f.reopen();
    assert.equal((await stat()).ctimeNs,before.ctimeNs);
    const l=await f.cache.acquire(spec());assert.ok(l);l.release();
  }
});

test('cache audit accepts only numeric reasons and never serializes user text',()=>{
  const notes=cacheNotes({inventory:180,source:30,profile:60,layout:30,legacy:60,other:'private message'});
  assert.deepEqual(notes.stats,{inventory:180,source:30,profile:60,layout:30,legacy:60});
  assert.doesNotMatch(notes.notes.join(' '),/private message/);
});

test('real cache leases are released during pressure and a paced retry authenticates only the interrupted block', {timeout:10000},async t=>{
  const f=await setup(t),key=spec(),file=await f.create(key);
  await delay(80);await changed(file);await f.reopen();
  const {acquireForExport}=await import('../server/export-cache-audit.js');
  const op={controller:new AbortController()},audit={};
  let live=true,pressure=true,reads=0;
  const pipeline={media:{renderCache:f.cache,exportSignal:()=>op.controller.signal,exportContext:{getStore:()=>op},
    isRecording:()=>live,cacheWriterHealth:()=>({state:pressure?'pressure':'healthy'})},
    spec:async()=>{reads++;return key;}};
  const plan={id,profile:{fps:60}},part={source,startMs:0,endMs:30000,from:0,to:30};
  const pending=acquireForExport(pipeline,plan,part,key,audit);
  for(let i=0;!op.cacheWaits&&i<100;i++)await delay(10);
  assert.equal(op.cacheWaits,1);assert.equal(f.cache.busySession(id),false);
  pressure=false;
  const lease=await pending;
  assert.equal(lease.file,file);assert.equal(reads,1);
  assert.deepEqual(audit,{digest:30,paced:30});
  lease.release();live=false;await f.reopen();
  const again=await f.cache.acquire(key);assert.ok(again);again.release();
});
