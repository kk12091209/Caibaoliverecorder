import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../server/store.js';
import {FLV_HEADER, Ingestor} from '../server/ingest.js';
import {flvTag} from './helpers/source-stream-fixture.js';

async function fixture(t) {
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'ingest-space-')));
  let now=0, store=new Store(root), ingest=new Ingestor(store,{now:()=>now});
  t.after(async()=>{ingest.stop(); store.close(); await fs.rm(root,{recursive:true,force:true});});
  const session=store.createSession({status:'finishing'});
  const file=path.join(root,'originals','source.flv');
  const packets=Array.from({length:3},(_,i)=>[flvTag(9,i*1000,100,{key:true}),flvTag(8,i*1000+20,20)]);
  const bytes=Buffer.concat([FLV_HEADER,...packets.flat()]);
  await fs.mkdir(path.dirname(file),{recursive:true}); await fs.writeFile(file,bytes);
  const source=store.addSource(session.id,file,0,session.created,true);
  const folder=path.join(root,'chunks',source.id), partial=path.join(folder,'00000001.flvpart.tmp');
  return {file,session,source,folder,partial,get store(){return store;},
    tick:()=>ingest.tick(), advance:ms=>{now+=ms;},
    restart:()=>{ingest.stop();store.close();store=new Store(root);ingest=new Ingestor(store,{now:()=>now});},
    row:()=>store.get('SELECT * FROM sources WHERE id=?',source.id),
    async verify() {
      const chunks=store.all('SELECT * FROM chunks WHERE source=? ORDER BY seq',source.id);
      assert.deepEqual(chunks.map(r=>r.seq),[0,1,2]);
      for (const {path:file,seq} of chunks) assert.deepEqual(await fs.readFile(file),Buffer.concat(packets[seq]));
      assert.deepEqual(store.all('SELECT seq FROM keyframes WHERE source=? ORDER BY seq',source.id).map(r=>r.seq),[0,1,2]);
      assert.equal(store.get('SELECT COUNT(*) AS n FROM chunk_identities WHERE source=?',source.id).n,3);
      assert.equal(this.row().error,'');assert.equal(this.row().pos,bytes.length);assert.equal(this.row().closed,2);
      assert.deepEqual(await fs.readFile(file),bytes);
      assert.deepEqual((await fs.readdir(folder)).sort(),chunks.map(item=>path.basename(item.path)));
    },
  };
}

function failSecondChunk(t,f,code) {
  const open=fs.open.bind(fs);
  let failed=false;
  t.mock.method(fs,'open',async (file,...args)=>{
    const out=await open(file,...args);
    if (file===f.partial && !failed) {
      failed=true;
      const write=out.writeFile.bind(out);
      t.mock.method(out,'writeFile',async bytes=>{
        await write(bytes.subarray(0,5));
        throw Object.assign(new Error('fault '+code),{code});
      });
    }
    return out;
  });
}

for (const code of ['ENOSPC','EDQUOT']) test(code+' 乐观写入失败后暂停，空间充足时按原文件位置精确续建索引',async t=>{
  const f=await fixture(t); failSecondChunk(t,f,code);
  let available=0n, probes=0;
  t.mock.method(fs,'statfs',async directory=>{
    assert.equal(directory,f.folder); probes++;
    return {bavail:available,bsize:1n};
  });
  await f.tick();
  assert.equal(f.row().error,'');assert.equal(f.row().closed,1);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM chunks').n,1);
  assert.equal((await fs.stat(f.partial)).size,0);
  await f.tick();assert.equal(probes,0);
  f.advance(30000);await f.tick();await f.tick();
  assert.equal(probes,1);assert.equal(f.store.get('SELECT COUNT(*) AS n FROM chunks').n,1);
  available=4n*1024n**3n;f.advance(30000);await f.tick();
  assert.equal(probes,2);await f.verify();
});

test('真实 SQLite FULL 自动回滚后保留原始错误，重启从已提交的分片继续',async t=>{
  const f=await fixture(t),store=f.store;
  store.db.exec('CREATE TABLE fixture_pages(data BLOB)');
  store.db.exec('PRAGMA max_page_count='+store.get('PRAGMA page_count').page_count);
  const run=store.run.bind(store);
  let full;
  t.mock.method(store,'run',(sql,...args)=>{
    if (!full && sql.startsWith('INSERT INTO keyframes') && args[2]===1) {
      try { store.db.exec('INSERT INTO fixture_pages VALUES(zeroblob(4194304))'); }
      catch(error) { full=error; throw error; }
    }
    return run(sql,...args);
  });
  await f.tick();
  assert.equal(full?.errcode,13);assert.equal(f.row().error,'');
  assert.equal(store.get('SELECT COUNT(*) AS n FROM chunks').n,1);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM chunk_identities').n,1);
  assert.ok((await fs.stat(f.partial.slice(0,-4))).size>0);
  store.db.exec('PRAGMA max_page_count=16384');
  f.restart();
  await f.tick();await f.verify();
});

test('等待空间期间已删除的来源不重新索引，其他磁盘 I/O 错误维持原有处理',async t=>{
  const f=await fixture(t);failSecondChunk(t,f,'ENOSPC');await f.tick();
  f.store.run('UPDATE sessions SET deleted_at=? WHERE id=?',new Date().toISOString(),f.session.id);
  t.mock.method(fs,'statfs',()=>assert.fail('已删除的来源不应探测磁盘'));
  f.advance(30000);await f.tick();
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM chunks').n,1);
  const other=await fixture(t);failSecondChunk(t,other,'EIO');await other.tick();
  assert.match(other.row().error,/EIO/);other.advance(30000);await other.tick();
  assert.equal(other.store.get('SELECT COUNT(*) AS n FROM chunks').n,1);
});
