import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../server/store.js';
import {writeRecordedSource} from './helpers/recorded-source.js';
import {DeletionMaintenance} from '../server/deletion-maintenance.js';
import {CompactStorage} from '../server/compact-storage.js';
import {Ingestor,FLV_HEADER} from '../server/ingest.js';
import {observeCoreRecordingFiles} from '../server/recording-file-receipts.js';

async function fixture(t) {
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-finder-cleanup-')));
  const store=new Store(root);
  t.after(async()=>{store.close();await fs.rm(root,{recursive:true,force:true});});
  const session=store.createSession({status:'finished'});
  const file=path.join(root,'originals','recording.flv');
  return {root,store,session,file};
}
const exists=async file=>!!await fs.stat(file).catch(error=>{if(error.code!=='ENOENT') throw error;});
async function tag(file) {
  if (process.platform==='darwin') {
    // Actual Finder user tags are stored as a plist in this xattr.
    const plist='<?xml version="1.0"?><plist version="1.0"><array><string>fixture</string></array></plist>';
    execFileSync('/usr/bin/xattr',['-w','com.apple.metadata:_kMDItemUserTags',plist,file]);
  } else {
    const before=await fs.stat(file,{bigint:true}),mode=Number(before.mode);
    // Two attribute writes can fall within the original NTFS clock tick.
    // Wait for a real change without rewriting any of the recorded bytes.
    for(let attempt=0;attempt<5;attempt++){
      await fs.chmod(file,mode&0o200 ? 0o444 : 0o644);
      await fs.chmod(file,mode);
      if((await fs.stat(file,{bigint:true})).ctimeNs!==before.ctimeNs) return;
      await delay(25);
    }
    assert.fail('changing and restoring file attributes did not advance ctime');
  }
}
function packet(type,bytes) {
  const tag=Buffer.alloc(15+bytes.length);
  tag[0]=type;tag.writeUIntBE(bytes.length,1,3);bytes.copy(tag,11);tag.writeUInt32BE(bytes.length+11,tag.length-4);
  return tag;
}
for(const mode of ['single','batch','maintenance','legacy confirmation']) {
  test('Finder 标签不妨碍同一原片清理 '+mode,async t=>{
    const {store,session,file}=await fixture(t);
    await writeRecordedSource(store,session,file);
    const old=await fs.stat(file,{bigint:true});
    await tag(file);
    const current=await fs.stat(file,{bigint:true});
    assert.equal(current.mtimeNs,old.mtimeNs);assert.notEqual(current.ctimeNs,old.ctimeNs);
    if(mode==='single') await store.deleteSession(session.id,true);
    else {
      store.confirmDeletion(session.id);
      if (mode==='legacy confirmation') store.run("UPDATE sessions SET purge_plan='new' WHERE id=?",session.id);
      if(mode==='maintenance') await new DeletionMaintenance(store).tick();
      else await store.deleteSession(session.id,true,{batch:true});
    }
    assert.equal(await exists(file),false);
  });
}
for(const change of ['replace','rewrite','shared','export']) {
  test('Finder 标签不扩大对以下文件的删除权限 '+change,async t=>{
    const {root,store,session,file}=await fixture(t);
    const video=Buffer.from('original video');
    await writeRecordedSource(store,session,file,{video});
    let expected=video;
    if (change==='shared') {
      const other=store.createSession({status:'finished'});
      store.run('UPDATE sessions SET archive=? WHERE id=?',file,other.id);
    }
    if (change==='export') store.run('INSERT INTO jobs(id,session,status,mode,file,data) VALUES(?,?,?,?,?,?)','export',session.id,'done','clean',file,'{}');
    let archive;
    if (change==='rewrite') {
      archive=path.join(root,'archives','archived.flv');await fs.mkdir(path.dirname(archive),{recursive:true});
      await fs.link(file,archive);store.run('UPDATE sessions SET archive=? WHERE id=?',archive,session.id);
      const previous=await fs.stat(file,{bigint:true});
      expected=Buffer.from('modified video');assert.equal(expected.length,video.length);
      await fs.writeFile(file,expected);
      if (process.platform!=='win32') {
        execFileSync('python3',['-c','import os,sys; os.utime(sys.argv[1],ns=(int(sys.argv[2]),int(sys.argv[3])))',file,String(previous.atimeNs),String(previous.mtimeNs)]);
        assert.equal((await fs.stat(file,{bigint:true})).mtimeNs,previous.mtimeNs);
      }
    }
    if(change==='replace'){await fs.rename(file,file+'.saved');await fs.writeFile(file,video);}
    await tag(file);
    await store.deleteSession(session.id,true);
    assert.deepEqual(await fs.readFile(file),expected);
    if(archive) assert.deepEqual(await fs.readFile(archive),expected);
  });
}

test('B站封口复用已索引的尾部，只补读首个可重写元数据和还未索引的字节',async t=>{
  const {store,session,file}=await fixture(t);
  const s=store.addSource(session.id,file,0,session.created), ingestor=new Ingestor(store);
  await fs.mkdir(path.dirname(file),{recursive:true});
  const header=packet(18,Buffer.from('first metadata')),video=packet(9,Buffer.concat([Buffer.from([0x17,1]),Buffer.alloc(512*1024)]));
  const writer=await fs.open(file,'wx+');
  let producerReads=0;
  try {
    const event={SessionId:'open',FileOpenTime:session.created,FileCreatedUnixMs:Number((await writer.stat({bigint:true})).birthtimeNs/1000000n)};
    await observeCoreRecordingFiles(store,s,'FileOpening',event);
    await writer.writeFile(Buffer.concat([FLV_HEADER,header,video]));
    await ingestor.tick();
    // The core rewrites onMetaData and emits one further tag before FileClosed.
    await writer.write(Buffer.from('F'),0,1,24);
    await writer.writeFile(packet(18,Buffer.from('last script')));
    const originalOpen=fs.open.bind(fs);
    t.mock.method(fs,'open',async (target,...args)=>{
      const handle=await originalOpen(target,...args);
      if (target===file && args[0]==='r') {
        const read=handle.read.bind(handle);
        handle.read=async (...parameters)=>{const result=await read(...parameters);producerReads+=result.bytesRead;return result;};
      }
      return handle;
    });
    await observeCoreRecordingFiles(store,s,'FileClosed',{...event,FileSize:(await writer.stat()).size});
  } finally {await writer.close();}
  assert.ok(producerReads>0 && producerReads<256,'large already-indexed video must not be read again at close');
  store.run('UPDATE sources SET closed=2 WHERE id=?',s.id);
  await tag(file);await store.deleteSession(session.id,true);assert.equal(await exists(file),false);
});


test('关片时索引积压的原片在常规整理时补齐完整摘要，标签后仍能清理',async t=>{
  const {store,session,file}=await fixture(t);
  const header=packet(18,Buffer.from('metadata'));
  const body=packet(9,Buffer.from([0x17,1,0,0,0,123]));
  const source=await writeRecordedSource(store,session,file,{video:Buffer.concat([FLV_HEADER,header,body])});
  // Simulate a sealed recording with no content digest (old schema or long indexing backlog).
  const row=store.get('SELECT fingerprint FROM source_file_receipts WHERE path=?',file);
  const identity=JSON.parse(row.fingerprint);delete identity.contentProof;
  store.run('UPDATE source_file_receipts SET fingerprint=? WHERE path=?',JSON.stringify(identity),file);
  store.run('UPDATE sources SET closed=1 WHERE id=?',source.id);
  store.run('INSERT INTO source_storage(source,eligible) VALUES(?,1)',source.id);
  const ingest=new Ingestor(store), storage=new CompactStorage(store);
  await ingest.tick();await storage.tick();
  assert.equal(store.get('SELECT mode FROM source_storage WHERE source=?',source.id).mode,'direct');
  const proof=JSON.parse(store.get('SELECT fingerprint FROM source_file_receipts WHERE path=?',file).fingerprint).contentProof;
  assert.ok(proof?.sha256);await storage.close();await tag(file);
  await store.deleteSession(session.id,true);assert.equal(await exists(file),false);
});

for (const modified of [false,true]) {
  test('旧版已保存清单在重试时'+(modified?'保护后来编辑的原片和归档硬链接':'仍能清除未变化的原片和归档'),async t=>{
    const {root,store,session,file}=await fixture(t);
    await writeRecordedSource(store,session,file,{video:'clip1'});
    const archive=path.join(root,'archives','archive.flv');
    await fs.mkdir(path.dirname(archive),{recursive:true});await fs.link(file,archive);
    store.run('UPDATE sessions SET archive=? WHERE id=?',archive,session.id);
    const locked=t.mock.method(fs,'unlink',async()=>{throw Object.assign(new Error('in use'),{code:'EBUSY'});});
    try {await assert.rejects(store.deleteSession(session.id,true),/EBUSY/);} finally {locked.mock.restore();}
    // The prior build stored stat fields without a content digest.
    const plan=JSON.parse(store.get('SELECT purge_plan FROM sessions WHERE id=?',session.id).purge_plan);
    for(const saved of plan.files) delete saved.contentProof;
    store.run('UPDATE sessions SET purge_plan=? WHERE id=?',JSON.stringify(plan),session.id);
    if(modified) {
      const before=await fs.stat(file,{bigint:true});
      await fs.writeFile(file,'clip2');
      if (process.platform!=='win32') execFileSync('python3',['-c','import os,sys; os.utime(sys.argv[1],ns=(int(sys.argv[2]),int(sys.argv[3])))',file,String(before.atimeNs),String(before.mtimeNs)]);
    }
    const result=await store.deleteSession(session.id,true);
    assert.equal(result.pending,false);
    if(modified){
      assert.equal(await fs.readFile(file,'utf8'),'clip2');
      assert.equal(await fs.readFile(archive,'utf8'),'clip2');
    } else {assert.equal(await exists(file),false);assert.equal(await exists(archive),false);}
  });
}
