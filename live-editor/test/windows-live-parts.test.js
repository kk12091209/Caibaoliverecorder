import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {Store} from '../server/store.js';
import {Ingestor, FLV_HEADER, sourceStream} from '../server/ingest.js';
import {CompactStorage} from '../server/compact-storage.js';
import {recordingAnchor} from '../server/recording-content.js';
import {flvTag} from './helpers/source-stream-fixture.js';
import {observePartSync, pairFull} from '../server/windows-live-parts.js';

const video=i=>flvTag(9,i*1000,512,{key:true});
const prefix=Buffer.concat([FLV_HEADER,flvTag(9,0,24,{header:true})]);
async function fixture(t,{owned=true,platform='win32',initial=prefix}={}){
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'win-parts-')));
  const store=new Store(root),dir=path.join(root,'originals');
  await fs.mkdir(dir,{recursive:true});
  const file=path.join(dir,'case.flv');
  await fs.writeFile(file,initial);
  const session=store.createSession({status:'recording'}),source=store.addSource(session.id,file);
  store.run("UPDATE sources SET xml='' WHERE id=?",source.id);
  if(owned){
    store.run('INSERT INTO source_storage(source,eligible) VALUES(?,1)',source.id);
    store.run('INSERT INTO source_file_receipts(source,path,anchor) VALUES(?,?,?)',source.id,file,
      recordingAnchor(await fs.stat(file,{bigint:true})));
  }
  let now=1e6;
  const current=()=>store.sources(session.id)[0];
  const ingest=new Ingestor(store,{platform,now:()=>now});
  const parts=()=>store.all('SELECT * FROM chunks WHERE source=? ORDER BY seq',source.id);
  const push=async(...bytes)=>{
    if(bytes.length)await fs.appendFile(file,Buffer.concat(bytes));
    await ingest.tick();
    assert.equal(current().error,'');
  };
  const end=async()=>{
    store.run('UPDATE sources SET closed=1 WHERE id=?',source.id);
    await push();
    assert.equal(current().closed,2);
    assert.equal(current().pos,(await fs.stat(file)).size);
    store.run("UPDATE sessions SET status='finished' WHERE id=?",session.id);
  };
  t.after(async()=>{ingest.stop();await store.storage?.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  return {store,file,source,current,parts,push,end,ingest,advance:n=>now+=n};
}

test('Windows pairs already received seconds only on owned, active recordings and fully syncs every published part',async t=>{
  const original=fs.open.bind(fs);
  let syncs=0;
  t.mock.method(fs,'open',async(file,...args)=>{
    const h=await original(file,...args);
    if(String(file).endsWith('.flvpart.tmp')){
      const sync=h.sync.bind(h);h.sync=async()=>{await sync();syncs++;};
    }
    return h;
  });
  const data=Array.from({length:61},(_,i)=>video(i));
  for(const owned of [true,false]){
    const f=await fixture(t,{owned});
    syncs=0;
    await f.push(...data);
    assert.equal(f.parts().length,owned?31:60);
    assert.equal(syncs,f.parts().length);
    assert.equal(f.ingest.healthSnapshot(f.source.id).pairedParts||0,owned?29:0);
    await f.end();
    assert.equal(syncs,f.parts().length);
    assert.deepEqual(Buffer.concat(await Promise.all(f.parts().map(p=>fs.readFile(p.path)))),Buffer.concat(data));
    const keys=f.store.all('SELECT * FROM keyframes ORDER BY time');
    assert.equal(keys.length,61);
    assert.equal(keys[3].offset,owned?data[2].length:0);
    assert.equal(f.parts().find(p=>p.start===30).end,owned?31:30);
  }
});

test('Windows pressure expires after three fast syncs, never extends a normal turn or a stalled last second',async t=>{
  const f=await fixture(t);
  await f.push(video(0),video(1));
  const s=f.ingest.states.get(f.source.id);
  Object.assign(s,{pairBudget:0,previousSlow:false});
  observePartSync(s,80);
  assert.equal(s.pairBudget,0);
  observePartSync(s,75);assert.equal(s.pairBudget,12);
  for(const ms of [10,20,9])observePartSync(s,ms);
  assert.equal(s.pairBudget,0);
  await f.push(video(2));observePartSync(s,787);
  await f.push(video(3));
  assert.equal(f.parts().length,2);
  f.advance(999);await f.push();assert.equal(f.parts().length,2);
  f.advance(1);await f.push();
  assert.equal(f.parts().length,3);
  assert.equal(f.current().pos,(await fs.stat(f.file)).size);
  assert.ok(pairFull({parts:[],bytes:4*1024*1024},video(0)));
  assert.ok(pairFull({parts:{length:4096},bytes:100},video(0)));
  await f.end();
});

test('Windows consumes the due tick before timing out, with only one poll of grace for advancing packets',async t=>{
  for(const delta of [0,0.2]){
    const f=await fixture(t);
    await f.push(video(0),video(1),video(2));
    const state=f.ingest.states.get(f.source.id);
    observePartSync(state,787);
    await f.push(video(3));
    f.advance(1000);
    await f.push(video(3.75),video(4-delta));
    if(delta){
      assert.equal(f.parts().length,2);
      f.advance(250);await f.push(video(3.95));
      assert.equal(f.parts().at(-1).end,3.95);
    }else{
      assert.equal(f.parts().at(-1).end,3.75);
      assert.equal(state.start,4);
    }
    assert.equal(f.parts().length,3);
    assert.equal(state.pairAt,null);
    await f.end();
  }
});

test('Windows full sync error preserves the exact committed prefix and resumes from the original bytes',async t=>{
  const f=await fixture(t);
  await f.push(video(0),video(1),video(2));
  const saved=f.current().pos;
  const original=fs.open.bind(fs);
  let failed=false;
  t.mock.method(fs,'open',async(file,...args)=>{
    const h=await original(file,...args);
    if(String(file).endsWith('.flvpart.tmp')&&!failed)h.sync=async()=>{
      assert.equal(f.current().pos,saved);failed=true;
      throw Object.assign(Error('out of space'),{code:'ENOSPC'});
    };
    return h;
  });
  await f.push(video(3),video(4));
  assert.ok(failed);assert.equal(f.current().pos,saved);assert.equal(f.parts().length,2);
  assert.equal(f.ingest.healthSnapshot(f.source.id).commitConfirmed,false);
  f.advance(31000);
  await f.push();await f.end();
  assert.deepEqual(Buffer.concat(await Promise.all(f.parts().map(p=>fs.readFile(p.path)))),
    Buffer.concat([0,1,2,3,4].map(video)));
});

test('Windows does not join across codec changes or a missing primary receipt',async t=>{
  const f=await fixture(t);
  const header=flvTag(9,0,24,{header:true});header[17]^=1;
  await f.push(video(0),video(1),video(2),header,video(3),video(4));
  assert.deepEqual(f.parts().map(p=>p.start),[0,1,2,3]);
  f.store.run('DELETE FROM source_file_receipts');
  await f.push(video(5),video(6),video(7),video(8));
  assert.deepEqual(f.parts().map(p=>p.start),[0,1,2,3,4,5,6,7]);
  await f.end();
});

test('Windows grouped real AVC and AAC preserve seek, source replay and compaction',async t=>{
  const payload=execFileSync(process.env.FFMPEG_PATH||'ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=24',
    '-f','lavfi','-i','sine=sample_rate=48000','-t','14','-c:v','libx264','-threads','1','-bf','0','-g','24','-sc_threshold','0',
    '-c:a','aac','-f','flv','pipe:1'],{maxBuffer:8*1024*1024});
  const read=async(f,from)=>Buffer.concat(await Array.fromAsync(sourceStream(f.store,f.source.id,from,14)));
  const f=await fixture(t,{initial:payload});
  await f.push();await f.end();
  assert.ok(f.parts().length<12);
  const reference=await fixture(t,{initial:payload,owned:false});
  await reference.push();await reference.end();
  const before=await Promise.all([0,3.5,9.5].map(n=>read(f,n)));
  for(const [i,n] of [0,3.5,9.5].entries())assert.deepEqual(before[i],await read(reference,n));
  const storage=new CompactStorage(f.store,{isBusy:()=>false});
  await storage.tick();
  assert.equal(f.store.get('SELECT mode FROM source_storage WHERE source=?',f.source.id).mode,'direct');
  for(const [i,n] of [0,3.5,9.5].entries())assert.deepEqual(await read(f,n),before[i]);
});
