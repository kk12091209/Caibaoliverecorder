import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../server/store.js';
import {Recorder} from '../server/recorder.js';
import {FLV_HEADER,Ingestor,sourceStream} from '../server/ingest.js';
import {acquireReader,sourceReaderCount,tags,originalTags} from '../server/storage-files.js';
import {sealedInventory,legacyBatchFiles} from '../server/material-file-ownership.js';
import {stableSourceFingerprint} from '../server/source-range-identity.js';
import {flvTag,collect} from './helpers/source-stream-fixture.js';

function input() {
  const pieces=[FLV_HEADER,flvTag(9,0,24,{header:true}),flvTag(8,0,8,{header:true})];
  for (let i=0;i<80;i++) pieces.push(flvTag(9,100*i,11660,{key:i%10===0}),flvTag(8,100*i,50));
  return Buffer.concat(pieces);
}
async function setup(t,{trusted=true,raw=input()}={}) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'recorder-original-'));
  const f={root,raw};
  f.open=()=>{f.store=new Store(root);f.ingestor=new Ingestor(f.store);};
  f.close=()=>{f.ingestor.stop();f.store.close();};
  f.open();
  t.after(async()=>{f.close();await fs.rm(root,{recursive:true,force:true});});
  const recorder=new Recorder(f.store),file=path.join(recorder.directory,'room','file.flv');
  await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,raw);
  const stat=await fs.stat(file,{bigint:true});
  const wall=new Date().toISOString();
  const emit=EventType=>recorder.event({EventType,EventId:EventType,EventTimestamp:wall,EventData:{
    SessionId:'recording',RoomId:123,RelativePath:'room/file.flv',FileOpenTime:wall,FileSize:raw.length,
    ...(trusted?{FileCreatedUnixMs:Number(stat.birthtimeNs/1000000n)}:{}),DanmakuFileCreated:false}});
  await emit('FileOpening');
  f.file=file;
  f.source=()=>f.store.get('SELECT * FROM sources WHERE path=?',file);
  f.id=f.source().id;
  f.storage=()=>f.store.get('SELECT * FROM source_storage WHERE source=?',f.id);
  f.seal=()=>emit('FileClosed');
  f.read=()=>f.ingestor.readSource(f.source());
  f.play=async(from=0,to=9,options={})=>(await collect(sourceStream(f.store,f.id,from,to,options))).bytes;
  f.chunks=()=>f.store.all('SELECT * FROM chunks WHERE source=? ORDER BY seq',f.id);
  return f;
}

test('verified late indexing uses direct FLV positions, keeps all logical windows and survives a restart',async t=>{
  const safe=await setup(t),ordinary=await setup(t,{trusted:false});
  for(const f of [safe,ordinary]){await f.seal();await f.read();assert.equal(f.source().closed,2);}
  assert.equal(safe.storage().mode,'direct');assert.equal(safe.storage().status,'done');
  assert.equal(ordinary.storage().mode,'chunks');
  assert.deepEqual(safe.chunks().map(c=>[c.seq,c.bytes,c.start,c.end]),ordinary.chunks().map(c=>[c.seq,c.bytes,c.start,c.end]));
  assert.equal(safe.chunks().length,8);
  await assert.rejects(fs.stat(path.join(safe.root,'chunks',safe.id)),{code:'ENOENT'});
  const fingerprint=await stableSourceFingerprint(safe.store,safe.source(),0,5);
  assert.ok(fingerprint);
  for (const [from,to,options] of [[0,9,{}],[1.23,5.67,{}],[6.99,7.86,{}],[0,9,{wholeSource:true}],[0,9,{appendAt:2.345}]]){
    const bytes=await safe.play(from,to,options);
    assert.deepEqual(bytes,await ordinary.play(from,to,options));
    const packets=options.appendAt?bytes:bytes.subarray(13);
    assert.equal(tags(packets).consumed,packets.length);
  }
  safe.close();safe.open();
  assert.equal(await stableSourceFingerprint(safe.store,safe.source(),0,5),fingerprint);
  assert.deepEqual(await safe.play(),safe.raw);assert.deepEqual(await fs.readFile(safe.file),safe.raw);
  assert.deepEqual(safe.store.all('PRAGMA foreign_key_check'),[]);
  safe.store.run("UPDATE direct_keyframes SET raw_offset=14 WHERE source=? AND seq=0",safe.id);
  await assert.rejects(safe.play(),{code:'PREP_SOURCE_STALE'});
  assert.equal(sourceReaderCount(safe.store,safe.id),0);
});

test('live playback reads stable spans and falls back on a changed, missing, or truncated original',async t=>{
  const f=await setup(t);await f.read();
  const opens=[],open=fs.open;
  t.mock.method(fs,'open',async (file,...args)=>{opens.push(file);return open(file,...args);});
  const expected=await f.play(0,3);
  assert.ok(opens.includes(f.file));
  assert.ok(!opens.some(x=>x.endsWith('.flvpart')));
  opens.length=0;
  const changed=Buffer.from(f.raw);changed[200]^=1;
  await fs.writeFile(f.file,changed);
  assert.deepEqual(await f.play(0,3),expected);
  assert.ok(opens.some(x=>x.endsWith('.flvpart')));
  await fs.truncate(f.file,100);
  assert.deepEqual(await f.play(0,3),expected);
  await fs.rename(f.file,f.file+'.moved');
  assert.deepEqual(await f.play(0,3),expected);
  await fs.writeFile(f.file,changed);
  assert.deepEqual(await f.play(0,3),expected);
  assert.equal(sourceReaderCount(f.store,f.id),0);
});

test('no direct commitment for incomplete, uncertain, leased, changed, or historically scanned sources',async t=>{
  for(const reason of ['partial','no-live','lease','replaced','folder','receipt','codec']){
    let raw=input();
    if(reason==='partial')raw=raw.subarray(0,-5);
    if(reason==='codec'){
      const changed=flvTag(9,5000,24,{header:true});changed[17]^=1;
      raw=Buffer.concat([raw,changed,flvTag(9,8100,400,{key:true})]);
    }
    const f=await setup(t,{raw});await f.seal();
    if(reason==='no-live')f.store.run('UPDATE sources SET live_opened=0 WHERE id=?',f.id);
    if(reason==='folder')await fs.mkdir(path.join(f.root,'chunks',f.id),{recursive:true});
    if(reason==='receipt')f.store.run("UPDATE source_file_receipts SET fingerprint='' WHERE source=?",f.id);
    if(reason==='replaced'){await fs.rename(f.file,f.file+'.old');await fs.writeFile(f.file,raw);}
    const lease=reason==='lease'?acquireReader(f.store,f.id):null;
    try{await f.read();}finally{lease?.release();}
    assert.equal(f.storage().mode,'chunks',reason);
    assert.equal(f.source().closed,2,reason);
    assert.ok(f.chunks().length>0,reason);await fs.access(f.chunks()[0].path);
    assert.equal(f.store.get('SELECT COUNT(*) n FROM direct_keyframes').n,0);
    assert.deepEqual(await fs.readFile(f.file),raw);
  }
});

test('a failed direct transaction leaves no partial rows or files and can be retried from the durable offset',async t=>{
  const f=await setup(t);await f.seal();
  const before=f.source();
  const run=f.store.run.bind(f.store);
  let keys=0;
  t.mock.method(f.store,'run',(sql,...params)=>{
    if (sql.startsWith('INSERT INTO direct_keyframes') && ++keys===3)
      throw Object.assign(new Error('full journal'),{code:'ENOSPC'});
    return run(sql,...params);
  });
  await assert.rejects(f.read(),{code:'ENOSPC'});
  assert.equal(keys,3);
  assert.equal(f.ingestor.states.has(f.id),false);
  assert.deepEqual(f.source(),before);
  for (const table of ['chunks','chunk_identities','keyframes','direct_keyframes','compact_chunks'])
    assert.equal(f.store.get('SELECT COUNT(*) n FROM '+table).n,0,table);
  await assert.rejects(fs.stat(path.join(f.root,'chunks',f.id)),{code:'ENOENT'});
  assert.equal(f.storage().mode,'chunks');
  await f.read();
  assert.equal(f.storage().mode,'direct');
  assert.deepEqual(await f.play(),f.raw);
});

test('replacement or a new reader immediately before commitment forces a fresh chunk index',async t=>{
  for (const reason of ['replace','lease']){
    const f=await setup(t);await f.seal();
    const flush=f.ingestor.flush.bind(f.ingestor);
    let triggered=false,lease;
    const replacement=Buffer.from(f.raw);
    t.mock.method(f.ingestor,'flush',async (source,state)=>{
      await flush(source,state);
      if (!state.draft || triggered || state.pos!==f.raw.length) return;
      triggered=true;
      if(reason==='lease')lease=acquireReader(f.store,f.id);
      else {
        replacement[250]^=1;
        await fs.rename(f.file,f.file+'.original');
        await fs.writeFile(f.file,replacement);
      }
    });
    try { await f.read(); } finally { lease?.release(); }
    assert.ok(triggered);
    assert.equal(f.storage().mode,'chunks');
    assert.equal(f.chunks().length,8);
    assert.deepEqual(await f.play(),replacement);
    assert.deepEqual(await fs.readFile(f.file),replacement);
    if(reason==='replace')assert.deepEqual(await fs.readFile(f.file+'.original'),f.raw);
  }
});

test('many small FLV tags cross draft batches without truncating either the index or recovery path',async t=>{
  const head=input(),all=[head];
  for (let i=0;i<9500;i++)all.push(flvTag(8,8000+Math.floor(i/10),24));
  const raw=Buffer.concat(all);
  for (const torn of [false,true]){
    const f=await setup(t,{raw:torn?raw.subarray(0,-1):raw});
    await f.seal();await f.read();
    assert.equal(f.source().closed,2);
    assert.equal(f.source().pos,raw.length-(torn?all.at(-1).length:0));
    assert.equal(f.storage().mode,torn?'chunks':'direct');
    if (torn) {
      assert.ok(f.source().error);
      assert.equal(f.store.get('SELECT COUNT(*) n FROM compact_chunks').n,0);
      await fs.access(f.chunks()[0].path);
    } else {
      assert.equal(f.source().error,'');
      assert.deepEqual(await f.play(0,10,{wholeSource:true}),raw);
    }
    assert.deepEqual(await fs.readFile(f.file),f.raw);
  }
});

test('abandoning a batched stream releases direct and active reader leases',async t=>{
  for (const direct of [true,false]){
    const f=await setup(t);
    if(direct)await f.seal();
    await f.read();
    const controller=new AbortController();
    const reader=sourceStream(f.store,f.id,0,8,{signal:controller.signal});
    let total=0;
    for await (const bytes of reader) {
      total+=bytes.length;
      if(total>160000) {controller.abort();break;}
    }
    assert.ok(total>160000 && total<f.raw.length);
    assert.equal(sourceReaderCount(f.store,f.id),0);
    assert.equal((await reader.next()).done,true);
  }
});

test('logical ranges never authorize deletion of a physical file at a would-be chunk path',async t=>{
  const f=await setup(t);await f.seal();await f.read();
  assert.equal(f.storage().mode,'direct');
  const session={...f.store.session(f.source().session),purge_started_at:new Date().toISOString()};
  const chunks=new Set(f.chunks().map(row=>row.path));
  const records=sealedInventory(f.store,session,f.root);
  assert.ok(records.some(r=>r.file===f.file && r.ownershipVerified));
  assert.ok(!records.some(r=>chunks.has(r.file)));
  const file=[...chunks][0];
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,'unrelated user file');
  const {plan,retained}=await legacyBatchFiles(f.store,session,undefined,f.root);
  assert.ok(!plan.files.some(r=>chunks.has(r.file)));
  assert.ok(retained.some(item=>item.path===file));
  assert.equal(await fs.readFile(file,'utf8'),'unrelated user file');
  assert.deepEqual(await f.play(),f.raw);
  assert.ok(await stableSourceFingerprint(f.store,f.source(),0,5));
});

test('original tag windows preserve offsets on short reads, split headers and large packets',async()=>{
  const block=1024*1024;
  const packets=[flvTag(9,0,block-19,{key:true}),flvTag(8,10,3*block+73),flvTag(9,90,64)];
  const bytes=Buffer.concat([FLV_HEADER,...packets]);
  const collectTags=async(end,maxRead,signal)=>{
    const spans=[],checkpoints=[];
    const handle={read:async(buffer,offset,length,position)=>{
      assert.ok(length<=block);
      const bytesRead=bytes.copy(buffer,offset,position,position+Math.min(length,maxRead));
      return {bytesRead};
    }};
    for await (const span of originalTags(handle,13,{signal,end,checkpoint:n=>checkpoints.push(n)}))
      spans.push(span);
    return {spans,checkpoints};
  };
  for (const cap of [block,137109]){
    const {spans,checkpoints}=await collectTags(bytes.length,cap);
    assert.deepEqual(spans.map(s=>s.tag),packets);
    assert.deepEqual(spans.map(s=>s.offset),[13,13+packets[0].length,bytes.length-packets[2].length]);
    assert.equal(checkpoints.reduce((a,n)=>a+n,0),bytes.length-13);
  }
  await assert.rejects(collectTags(bytes.length-1,block),/完整数据包/);
  assert.deepEqual(await collectTags(bytes.length,block,AbortSignal.abort()),{spans:[],checkpoints:[]});
  bytes[bytes.length-1]^=1;
  await assert.rejects(collectTags(bytes.length,block),/边界校验/);
});

test('sealed windows hash all bytes across a large keyframe, a proof split and later tags',async t=>{
  const block=1024*1024;
  const raw=Buffer.concat([input(),flvTag(9,8000,2*block+91,{key:true}),flvTag(8,8010,37),
    flvTag(9,9000,124,{key:true}),flvTag(8,9020,128)]);
  for(const corrupt of [false,true]){
    const f=await setup(t,{raw});await f.seal();
    const where=' WHERE source=? AND path=?';
    const proof=JSON.parse(f.store.get('SELECT fingerprint FROM source_file_receipts'+where,f.id,f.file).fingerprint);
    const prefix=block+293;
    const digest=createHash('sha256').update(raw.subarray(prefix)).digest();
    const sha256=createHash('sha256').update(raw.subarray(0,prefix)).update(digest).digest('hex');
    Object.assign(proof.contentProof,{prefix,sha256:corrupt?'0'.repeat(64):sha256});
    f.store.run('UPDATE source_file_receipts SET fingerprint=?'+where,JSON.stringify(proof),f.id,f.file);
    await f.read();
    assert.equal(f.storage().mode,corrupt?'chunks':'direct');
    assert.deepEqual(await f.play(0,10,{wholeSource:true}),raw);
    assert.deepEqual(await fs.readFile(f.file),raw);
    assert.equal(f.chunks().length,10);
    assert.equal(f.store.get('SELECT count(*) n FROM compact_chunks').n,corrupt?0:10);
  }
});
