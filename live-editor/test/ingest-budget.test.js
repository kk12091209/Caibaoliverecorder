import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {Store} from '../server/store.js';
import {Ingestor,FLV_HEADER,tags} from '../server/ingest.js';
import {flvTag} from './helpers/source-stream-fixture.js';

async function fixture(t,options={}) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ingest-budget-')),store=new Store(root);
  let now=1000;
  const ingest=new Ingestor(store,{now:()=>now,...options});
  t.after(async()=>{ingest.stop();store.close();await fs.rm(root,{recursive:true,force:true});});
  async function add(name,packets) {
    const session=store.createSession({status:'recording'}),file=path.join(root,name+'.flv');
    await fs.writeFile(file,Buffer.concat([FLV_HEADER,...packets]));
    return store.addSource(session.id,file,0,new Date().toISOString(),false);
  }
  const source=id=>store.get('SELECT * FROM sources WHERE id=?',id);
  return {root,store,ingest,add,source,advance(ms){now+=ms;}};
}
test('tag slices retain byte boundaries, packet checks and limits without offset wrappers',()=>{
  const prefix=Buffer.alloc(37);
  const data=Buffer.concat([prefix,flvTag(9,0,96,{key:true}),flvTag(8,11,80),flvTag(9,37,91)]).subarray(prefix.length);
  for (const end of [0,13,100,data.length-1,data.length]) {
    const input=data.subarray(0,end);
    for (const limit of [1,2,Infinity]) {
      const legacy=tags(input,limit),slices=tags(input,limit,false);
      assert.equal(slices.consumed,legacy.consumed);
      assert.deepEqual(slices.items.map(tag=>({tag,offset:tag.byteOffset-input.byteOffset})),legacy.items);
    }
  }
  data[data.length-1]^=1;
  for (const offsets of [true,false]) assert.throws(()=>tags(data,Infinity,offsets),/边界校验/);
});

test('a delayed or failed file sync cannot publish a chunk or advance its cursor', {timeout:10000}, async t=>{
  const {ingest,add,store,source,advance}=await fixture(t);
  const first=flvTag(9,0,256,{key:true});
  const room=await add('sync',[first,flvTag(9,1000,128,{key:true})]);
  const open=fs.open.bind(fs);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let failed=false;
  t.mock.method(fs,'open',async(file,...args)=>{
    const handle=await open(file,...args);
    if (!failed && String(file).endsWith('.flvpart.tmp')) handle.sync=async()=>{
      entered.resolve();
      await release.promise;
      failed=true;
      throw Object.assign(Error('full'),{code:'ENOSPC'});
    };
    return handle;
  });
  const tick=ingest.tick();
  await entered.promise;
  const count=()=>store.get('SELECT COUNT(*) n FROM chunks').n;
  try {
    assert.equal(count(),0);
    assert.equal(source(room.id).pos,13);
  } finally {release.resolve();await tick;}
  assert.equal(count(),0);
  assert.equal(source(room.id).pos,13);
  advance(31000);
  await ingest.tick();
  assert.equal(count(),1);
  const part=store.get('SELECT path,sha256 FROM chunks JOIN chunk_identities USING(source,seq)');
  assert.deepEqual(await fs.readFile(part.path),first);
  assert.equal(part.sha256,createHash('sha256').update(first).digest('hex'));
});

test('whole live reads share their backing bytes but a small tail releases a large read',async t=>{
  const {add,ingest,store}=await fixture(t);
  const first=flvTag(9,0,16384,{key:true}),second=flvTag(9,300,16384);
  const room=await add('buffers',[first,second]);
  await ingest.tick();
  const state=ingest.states.get(room.id);
  assert.equal(state.parts[0].buffer,state.parts[1].buffer);
  assert.equal(state.parts[0].buffer.byteLength,first.length+second.length);
  const body=flvTag(9,800,128*1024),tail=flvTag(9,1000,64,{key:true});
  await fs.appendFile(room.path,Buffer.concat([body,tail]));
  await ingest.tick();
  assert.deepEqual(state.parts,[tail]);
  assert.ok(state.parts[0].buffer.byteLength<body.length);
  const part=store.get('SELECT path FROM chunks WHERE source=? AND seq=0',room.id);
  assert.deepEqual(await fs.readFile(part.path),Buffer.concat([first,second,body]));
});

test('frozen timestamps hit a per-source budget, release memory and preserve original media',async t=>{
  const f=await fixture(t,{maxBufferedBytes:256});
  const broken=await f.add('stalled',Array.from({length:8},()=>flvTag(9,0,80,{key:true})));
  const healthy=await f.add('healthy',[flvTag(9,0,60,{key:true}),flvTag(9,1000,60,{key:true})]);
  const before=await fs.readFile(broken.path);
  await f.ingest.tick();
  assert.match(f.source(broken.id).error,/缓存/);
  assert.equal(f.ingest.states.has(broken.id),false);
  assert.equal(f.source(healthy.id).error,'');
  assert.ok(f.store.all('SELECT * FROM chunks WHERE source=?',healthy.id).length);
  assert.deepEqual(await fs.readFile(broken.path),before);
});
test('multiple rooms share the total pending budget and deleting a source releases it',async t=>{
  const f=await fixture(t,{maxBufferedBytes:512,maxTotalBufferedBytes:256});
  const a=await f.add('a',[flvTag(9,0,160,{key:true})]),b=await f.add('b',[flvTag(9,0,160,{key:true})]);
  await f.ingest.tick();
  assert.equal(f.ingest.states.size,1);
  const failed=[a,b].find(s=>f.source(s.id).error);
  assert.match(f.source(failed.id).error,/总缓存/);
  const retained=[a,b].find(s=>s.id!==failed.id);
  f.store.run("UPDATE sessions SET deleted_at='test' WHERE id=?",retained.session);
  await f.ingest.tick();assert.equal(f.ingest.states.size,0);
  f.store.run("UPDATE sources SET error='' WHERE id=?",failed.id);
  await f.ingest.tick();assert.equal(f.ingest.states.has(failed.id),true);
});
test('continued packets without forward media time expire but a normal reconnect can progress',async t=>{
  const f=await fixture(t,{stalledMediaMs:1000});
  const frozen=await f.add('frozen',[flvTag(9,100,60,{key:true})]),normal=await f.add('normal',[flvTag(9,100,60,{key:true})]);
  await f.ingest.tick();f.advance(1200);
  await fs.appendFile(frozen.path,flvTag(9,90,60,{key:true}));
  await fs.appendFile(normal.path,flvTag(9,1300,60,{key:true}));
  await f.ingest.tick();assert.match(f.source(frozen.id).error,/时间戳/);assert.equal(f.source(normal.id).error,'');
  assert.equal(f.ingest.states.has(frozen.id),false);
});
test('many tiny tags cannot exhaust object overhead and a closed tail frees its state',async t=>{
  const f=await fixture(t,{maxBufferedTags:3});
  const source=await f.add('tiny',Array.from({length:4},()=>flvTag(8,0,4)));
  await f.ingest.tick();assert.match(f.source(source.id).error,/数据包/);
  const good=await f.add('tail',[flvTag(9,0,50,{key:true})]);
  await fs.appendFile(good.path,Buffer.from([9,0]));
  f.store.run('UPDATE sources SET closed=1 WHERE id=?',good.id);
  await f.ingest.tick();assert.equal(f.ingest.states.has(good.id),false);
});

async function liveRooms(t,options){
  const f=await fixture(t,options),rooms=[];
  for(let i=0;i<4;i++){
    const source=await f.add('room-'+i,[flvTag(9,0,80,{key:true})]);
    await fs.writeFile(source.xml,'<i>');
    rooms.push(source);
  }
  await f.ingest.tick();
  const append=async (at,large=-1)=>{
    for(const [i,source] of rooms.entries()){
      await fs.appendFile(source.path,flvTag(9,at*1000,i===large?1024*1024:120,{key:true}));
      await fs.appendFile(source.xml,`<d p="${at},1,25,16777215,0,0,${i+1},0" user="user">${i}-${at}</d>`);
    }
  };
  const texts=()=>f.store.all('SELECT text FROM danmaku ORDER BY text').map(row=>row.text);
  return {...f,rooms,append,texts};
}

test('independent rooms index each tag once when a large live tail needs a serial retry',async t=>{
  const {ingest,rooms,source,store,append,texts}=await liveRooms(t);
  await append(1,2);
  await ingest.tick();
  await append(2);
  await ingest.tick();
  assert.deepEqual(texts(),rooms.flatMap((_,i)=>[i+'-1',i+'-2']));
  for(const room of rooms){
    const row=source(room.id);
    assert.equal(row.error,'');
    assert.equal(row.xmlpos,(await fs.stat(room.xml)).size);
    assert.deepEqual(store.all('SELECT seq FROM chunks WHERE source=? ORDER BY seq',room.id).map(c=>c.seq),[0,1]);
    assert.equal(store.get('SELECT count(*) n FROM keyframes WHERE source=?',room.id).n,2);
  }
});

test('one full disk does not stop other live rooms and does not advance the failed cursor',async t=>{
  const {ingest,rooms,source,append,texts,advance}=await liveRooms(t);
  const flush=ingest.flush.bind(ingest);
  ingest.flush=async(row,state)=>{
    if(row.id===rooms[1].id)throw Object.assign(Error('full'),{code:'ENOSPC'});
    return flush(row,state);
  };
  await append(1);
  await ingest.tick();
  assert.deepEqual(texts(),['0-1','2-1','3-1']);
  assert.equal(source(rooms[1].id).pos,13);
  assert.equal(source(rooms[1].id).error,'');
  ingest.flush=flush;
  advance(31000);
  await ingest.tick();
  assert.deepEqual(texts(),['0-1','1-1','2-1','3-1']);
});

test('stop drains outstanding readers without starting any chat work or a second tick',async t=>{
  const {ingest,append,texts}=await liveRooms(t);
  await append(1);
  let release,entered=0;
  const gate=new Promise(resolve=>{release=resolve;});
  ingest.readSource=async()=>{entered++;await gate;};
  const first=ingest.tick();
  await new Promise(resolve=>setImmediate(resolve));
  const count=entered;
  assert.ok(count>=1 && count<=4);
  await ingest.tick();
  assert.equal(entered,count);
  ingest.stop();release();
  await first;
  assert.equal(ingest.busy,false);
  assert.deepEqual(texts(),[]);
});

test('rollback isolates invalid XML writes without publishing partial cursors',{skip:process.platform!=='darwin'},async t=>{
  const {ingest,rooms,source,store,append,texts}=await liveRooms(t);
  await append(1);
  const original=store.transaction.bind(store);
  let rollbacks=0;
  store.transaction=fn=>original(()=>{
    const out=fn();
    if(!rollbacks && store.get('SELECT count(*) n FROM danmaku').n===4){
      rollbacks++;
      throw Error('artificial failure before commit');
    }
    return out;
  });
  await ingest.tick();
  assert.equal(rollbacks,1);
  assert.deepEqual(texts(),['0-1','1-1','2-1','3-1']);
  store.transaction=original;
  const cursor=source(rooms[1].id).xmlpos;
  store.db.exec("CREATE TEMP TRIGGER block_one BEFORE INSERT ON danmaku WHEN NEW.text='1-2' BEGIN SELECT RAISE(ABORT,'bad row'); END");
  await append(2);
  await ingest.tick();
  assert.match(source(rooms[1].id).error,/bad row/);
  assert.equal(source(rooms[1].id).xmlpos,cursor);
  assert.deepEqual(texts(),['0-1','0-2','1-1','2-1','2-2','3-1','3-2']);
});

test('the final cursor check drops stale, deleted and stopped inputs from a shared commit',{skip:process.platform!=='darwin'},async t=>{
  const {ingest,rooms,store,source,append,texts}=await liveRooms(t);
  await append(1);
  const write=ingest.writeActiveChats.bind(ingest);
  ingest.writeActiveChats=async(tasks,...args)=>{
    assert.equal(tasks.length,4);
    store.run('UPDATE sources SET xmlpos=xmlpos+1 WHERE id=?',rooms[1].id);
    store.run("UPDATE sessions SET deleted_at='gone' WHERE id=?",rooms[2].session);
    store.run('UPDATE sources SET closed=1 WHERE id=?',rooms[3].id);
    return write(tasks,...args);
  };
  await ingest.tick();
  assert.deepEqual(texts(),['0-1']);
  assert.equal(source(rooms[1].id).xmlpos,1);
  assert.equal(source(rooms[2].id).xmlpos,0);
  assert.equal(source(rooms[3].id).xmlpos,0);
});

for(const slow of [false,true])test('large XML and partial UTF-8 keep their own cursors while another room finishes'+(slow?' after yielding to the next tick':''),async t=>{
  const {ingest,rooms,store,source,append,texts}=await liveRooms(t);
  // A busy disk can consume the 230 ms backlog budget. Exercise both
  // scheduling orders with real files, independently of other test I/O.
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const index=ingest.indexChatBatch.bind(ingest);
  if(slow)ingest.indexChatBatch=(row,...args)=>{
    if(row.id===rooms[1].id)now+=350;
    return index(row,...args);
  };
  await append(1);
  const prefix=(await fs.stat(rooms[0].xml)).size;
  const xml=Buffer.from('<d p="2,1,25,16777215,0,0,1,0">尾部消息</d>');
  await fs.appendFile(rooms[0].xml,xml.subarray(0,xml.length-6));
  await fs.appendFile(rooms[1].xml,' '.repeat(66000)+xml.toString());
  await fs.appendFile(rooms[2].xml,'</i>');
  store.run('UPDATE sources SET closed=1 WHERE id=?',rooms[2].id);
  await ingest.tick();
  assert.equal(source(rooms[2].id).closed,2);
  assert.equal(source(rooms[0].id).xmlpos,prefix);
  if(slow){
    assert.deepEqual(texts(),['0-1','1-1','2-1','3-1']);
    assert.equal(source(rooms[1].id).xmlpos,prefix);
    await ingest.tick();
  }
  assert.equal(source(rooms[0].id).xmlpos,prefix);
  assert.equal(source(rooms[1].id).xmlpos,(await fs.stat(rooms[1].xml)).size);
  assert.equal(texts().filter(x=>x==='尾部消息').length,1);
  await fs.appendFile(rooms[0].xml,xml.subarray(-6));
  await ingest.tick();
  assert.equal(texts().filter(x=>x==='尾部消息').length,2);
  assert.equal(texts().length,6);
});

test('recycled pages never overwrite a pending frame when an input spans a boundary',{skip:process.platform!=='darwin'},async t=>{
  const {rooms,ingest,store}=await liveRooms(t);
  const first=new Set(),all=new Set();
  for(let i=1;i<=30;i++) {
    for (const [id,room] of rooms.entries()) {
      const packets=[0,1,2,3].map(n=>{
        const time=i*200+n*50+30;
        const tag=flvTag(9,time,23000,{key:n===0});
        tag.writeUInt32BE((id*100+i)*4+n,24);
        return tag;
      });
      // Change boundary phase. The first tag of the next read may complete
      // an old sequence before the remaining tags start a new one.
      if (i%5===0) packets.unshift(flvTag(8,i*200-5,256));
      await fs.appendFile(room.path,Buffer.concat(packets));
    }
    await ingest.tick();
    for(const {id} of rooms) {
      const {pages}=ingest.states.get(id);
      assert.ok(pages?.length>0 && pages.length<=5);
      for(const p of pages) {
        if(i===1) first.add(p.data);
        all.add(p.data);
      }
    }
  }
  assert.equal(first.size,4);
  assert.ok(all.size<=20);
  await ingest.tick();
  for(const room of rooms) {
    assert.equal(ingest.states.get(room.id).pages,undefined);
    store.run('UPDATE sources SET closed=1 WHERE id=?',room.id);
  }
  await ingest.tick();
  for (const room of rooms) {
    const chunks=store.all('SELECT path FROM chunks WHERE source=? ORDER BY seq',room.id);
    assert.equal(chunks.length,7);
    const body=await Promise.all(chunks.map(r=>fs.readFile(r.path)));
    assert.deepEqual(Buffer.concat([FLV_HEADER,...body]),await fs.readFile(room.path));
  }
});

test('short vector writes preserve chunk digests and a full disk retries only the failed room', {skip:process.platform!=='darwin'}, async t=>{
  const {rooms,ingest,store,append,source,advance}=await liveRooms(t);
  const big=flvTag(9,500,300000);
  for (const room of rooms) await fs.appendFile(room.path,big);
  await ingest.tick();
  const open=fs.open.bind(fs);
  let short=0, failedPath;
  t.mock.method(fs,'open',async (file,...args)=>{
    const handle=await open(file,...args);
    if (String(file).endsWith('.flvpart.tmp')) {
      handle.writev=async parts=>{
        const bytesWritten=parts[0].length+13;
        await handle.writeFile(Buffer.concat(parts).subarray(0,bytesWritten));
        if (!failedPath && path.basename(path.dirname(file))===rooms[1].id) {
          failedPath=file;
          throw Object.assign(Error('full'),{code:'ENOSPC'});
        }
        short++;
        return {bytesWritten};
      };
    }
    return handle;
  });
  await append(1);
  await ingest.tick();
  assert.equal(short,3);
  assert.equal((await fs.stat(failedPath)).size,0);
  assert.equal(source(rooms[1].id).pos,13);
  assert.equal(store.get('SELECT COUNT(*) n FROM chunks').n,3);
  advance(31000);
  await ingest.tick();
  const expected=Buffer.concat([flvTag(9,0,80,{key:true}),big]);
  for (const room of rooms) {
    const row=store.get('SELECT path,sha256 FROM chunks JOIN chunk_identities USING(source,seq) WHERE source=?',room.id);
    assert.deepEqual(await fs.readFile(row.path),expected);
    assert.equal(row.sha256,createHash('sha256').update(expected).digest('hex'));
  }
});
