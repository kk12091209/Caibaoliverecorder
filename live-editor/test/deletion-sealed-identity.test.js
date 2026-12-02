import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../server/store.js';
import {fingerprint} from '../server/storage-files.js';
import {SessionDeletion} from '../server/session-deletion.js';
import {DeletionMaintenance} from '../server/deletion-maintenance.js';
import {cleanPendingMaterials} from '../server/material-cleanup-batch.js';
import {writeRecordedChunk} from './helpers/recorded-source.js';
import {observeCoreRecordingFiles} from '../server/recording-file-receipts.js';
import {DatabaseSync} from 'node:sqlite';

async function write(file, data) {
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,data);
  return file;
}

async function library(t) {
  const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-cleanup-identity-')));
  const data=path.join(base,'data');
  const f={base,data,store:new Store(data)};
  t.after(async()=>{f.store.close();await fs.rm(base,{recursive:true,force:true});});
  const session=f.store.createSession({status:'finished'});
  f.file=await write(path.join(data,'originals','sample.flv'),'original');
  f.source=f.store.addSource(session.id,f.file,0,session.created,true);
  f.store.run('UPDATE sources SET closed=2 WHERE id=?',f.source.id);
  f.id=session.id;
  f.reopen=()=>{f.store.close();f.store=new Store(data);};
  return f;
}

async function clean(store,id,entry) {
  const deletion=new SessionDeletion({store,density:{drop(){}}});
  try {
    if(entry==='单条重试') await deletion.start(id,{retry:true}).done;
    if(entry==='批量清理') {
      const result=await cleanPendingMaterials(store,deletion,{ids:[id],confirmed:true});
      assert.equal(result.completed,1,JSON.stringify(result));
    }
    if(entry==='后台维护') {
      const maintenance=new DeletionMaintenance(store,{remove:(key,options)=>deletion.delete(key,options)});
      try {await maintenance.tick();} finally {await maintenance.close();}
    }
  } finally {await deletion.close();}
  assert.deepEqual(store.pendingCleanup(),[]);
}

const entries=['单条重试','批量清理','后台维护'];
const missing=file=>assert.rejects(fs.access(file),{code:'ENOENT'});

test('首次正常删除也保护只有登记路径、没有封口凭据的同名录像和弹幕',async t=>{
  const f=await library(t);
  const xml=f.source.xml;
  await write(xml,'original chat');
  await fs.rename(f.file,f.file+'.moved');
  await fs.rename(xml,xml+'.moved');
  await write(f.file,'user recording at old path');
  await write(xml,'user chat at old path');
  const deletion=new SessionDeletion({store:f.store,density:{drop(){}}});
  try {assert.equal((await deletion.start(f.id).done).pending,false);} finally {await deletion.close();}
  assert.equal(await fs.readFile(f.file,'utf8'),'user recording at old path');
  assert.equal(await fs.readFile(xml,'utf8'),'user chat at old path');
  assert.deepEqual(f.store.pendingCleanup(),[]);
});

for(const entry of entries){
  test(entry+'恢复未盘点任务，保护先于确认创建、确认后才移入的录像和弹幕',async t=>{
    const f=await library(t);
    await write(f.source.xml,'original chat');
    const spare=await write(path.join(f.base,'saved.flv'),'different recording');
    const spareChat=await write(path.join(f.base,'saved.xml'),'different chat');
    const chunk=await writeRecordedChunk(f.store,f.source,0,path.join(f.data,'chunks',f.source.id,'00000000.flvpart'),'own chunk');
    const exported=await write(path.join(f.base,'exports','final.mp4'),'finished export');
    f.store.run("INSERT INTO jobs(id,session,status,file,data) VALUES('export',?,'done',?,'{}')",f.id,exported);
    await new Promise(resolve=>setTimeout(resolve,10));
    f.store.confirmDeletion(f.id);
    await fs.rename(f.file,f.file+'.old');
    await fs.rename(f.source.xml,f.source.xml+'.old');
    await fs.rename(spare,f.file);
    await fs.rename(spareChat,f.source.xml);
    f.reopen();
    await clean(f.store,f.id,entry);
    assert.equal(await fs.readFile(f.file,'utf8'),'different recording');
    assert.equal(await fs.readFile(f.source.xml,'utf8'),'different chat');
    assert.equal(await fs.readFile(exported,'utf8'),'finished export');
    await missing(chunk);
  });

  for(const inventoried of [false,true]) {
    const when=inventoried?'清单已保存、文件被占用后':'首次清点前';
    test(entry+'在'+when+'拔掉原片盘，接回后按持久凭据补清',async t=>{
      const f=await library(t);
      const mount=path.dirname(f.file),parked=path.join(f.base,'detached');
      const dev=BigInt(f.store.cleanupStorage[0])+123n;
      // Simulate the media device number; all file content, inode and timestamps are real.
      let connected=true;
      const readVolume=async file=>connected && (file===mount||file.startsWith(mount+path.sep))
        ? 'test:recording-volume' : 'test:library-volume';
      f.store.readCleanupVolume=readVolume;
      const reopen=f.reopen;
      f.reopen=()=>{reopen();f.store.readCleanupVolume=readVolume;};
      const lstat=fs.lstat.bind(fs);
      t.mock.method(fs,'lstat',async(file,options)=>{
        const stat=await lstat(file,options);
        if(connected && typeof file==='string' && (file===mount||file.startsWith(mount+path.sep))) {
          stat.dev=options?.bigint?dev:Number(dev);
        }
        return stat;
      });
      f.store.run('INSERT INTO source_storage(source,fingerprint) VALUES(?,?)',f.source.id,
        fingerprint(await fs.lstat(f.file,{bigint:true})));
      f.store.confirmDeletion(f.id);
      if(inventoried) {
        const unlink=fs.unlink.bind(fs);
        const lock=t.mock.method(fs,'unlink',async file=>{
          if(file===f.file) throw Object.assign(new Error('sharing violation'),{code:'EBUSY'});
          await unlink(file);
        });
        try {assert.equal((await f.store.deleteSession(f.id,true)).pending,true);} finally {lock.mock.restore();}
        const plan=JSON.parse(f.store.get('SELECT purge_plan FROM sessions WHERE id=?',f.id).purge_plan);
        assert.deepEqual(plan.files.map(item=>item.file),[f.file]);
      }
      await fs.rename(mount,parked);connected=false;
      await fs.mkdir(mount);
      f.reopen();
      await clean(f.store,f.id,entry);
      const tickets=()=>f.store.all('SELECT path FROM deferred_cleanup WHERE session=?',f.id).map(row=>row.path);
      assert.deepEqual(tickets(),[f.file]);
      f.reopen();
      assert.deepEqual(tickets(),[f.file]);
      await fs.rmdir(mount);await fs.rename(parked,mount);connected=true;
      const maintenance=new DeletionMaintenance(f.store);
      try {await maintenance.tick();} finally {await maintenance.close();}
      await missing(f.file);
      assert.deepEqual(tickets(),[]);
    });
  }
}


for (const mode of ['直接删除','批量清理']) for (const change of ['替换文本','导出新增引用']) {
  test(mode+'在读取诊断日志头部期间遇到'+change+'会保留文件',async t=>{
    const f=await library(t),log=f.file.replace(/\.flv$/,'.txt'),token='a'.repeat(32);
    const text='Caibo-Recorder-Log: '+token+'\nrecording diagnostics';
    await write(log,text);
    f.store.run('UPDATE sources SET closed=0 WHERE id=?',f.source.id);
    const source=f.store.get('SELECT * FROM sources WHERE id=?',f.source.id);
    const birth=async file=>Number((await fs.stat(file,{bigint:true})).birthtimeNs/1000000n);
    const evt={SessionId:f.id,FileOpenTime:new Date().toISOString(),FileSize:8,FileCreatedUnixMs:await birth(f.file)};
    await observeCoreRecordingFiles(f.store,source,'FileOpening',evt);
    await observeCoreRecordingFiles(f.store,source,'FileClosed',{...evt,DiagnosticLog:{
      Token:token,FileCreatedUnixMs:await birth(log),FileSize:Buffer.byteLength(text)}});
    f.store.run('UPDATE sources SET closed=2 WHERE id=?',source.id);
    const oldLog=log+'.previous',edited=await write(log+'.editor-save','user notes');
    // The application has checked the original handle. Carry out a real editor
    // save or commit an export reference on another SQLite connection as it closes.
    let changed=false;
    const open=fs.open.bind(fs);
    t.mock.method(fs,'open',async(file,...args)=>{
      const handle=await open(file,...args);
      if(file!==log || changed)return handle;
      const close=handle.close.bind(handle);
      handle.close=async()=>{
        await close();
        if(changed)return;
        changed=true;
        if(change==='替换文本'){
          await fs.rename(log,oldLog);
          await fs.rename(edited,log);
        }else{
          const writer=new DatabaseSync(path.join(f.data,'editor.sqlite'));
          try{writer.prepare("INSERT INTO jobs(id,status,file,data) VALUES('new-export','done',?,'{}')").run(log);}
          finally{writer.close();}
        }
      };
      return handle;
    });
    if(mode==='批量清理') f.store.confirmDeletion(f.id);
    const result=await f.store.deleteSession(f.id,true,{batch:mode==='批量清理'});
    assert.equal(changed,true);
    assert.equal(result.pending,false);
    await missing(f.file);
    assert.equal(await fs.readFile(log,'utf8'),change==='替换文本'?'user notes':text);
    assert.equal(await fs.readFile(change==='替换文本'?oldLog:edited,'utf8'),change==='替换文本'?text:'user notes');
    assert.equal(result.deletedFiles,1);
  });
}
