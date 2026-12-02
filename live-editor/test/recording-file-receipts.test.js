import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../server/store.js';
import {Recorder} from '../server/recorder.js';
import {Ingestor,FLV_HEADER} from '../server/ingest.js';
import {recordingFileReceipts, sealWrittenRecordingFiles, observeCoreRecordingFiles} from '../server/recording-file-receipts.js';
import {fingerprint} from '../server/storage-files.js';

async function fixture(t) {
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-producer-receipt-')));
  const store=new Store(root);
  t.after(async()=>{store.close();await fs.rm(root,{recursive:true,force:true});});
  const session=store.createSession();
  const dir=path.join(root,'originals');
  await fs.mkdir(dir,{recursive:true});
  const source=store.addSource(session.id,path.join(dir,'capture.flv'));
  const files=()=>recordingFileReceipts(store,session.id);
  return {store,session,source,files};
}

test('独占写入的原片和弹幕具有真实封口指纹；同名笔记不登记，替换文件不能沿用写入句柄',async t=>{
  const {store,source,files}=await fixture(t);
  const flv=await fs.open(source.path,'wx'),xml=await fs.open(source.xml,'wx+');
  try {
    await flv.writeFile('video');await xml.writeFile('chat');
    await fs.writeFile(source.path.replace(/\.flv$/,'.txt'),'personal note');
    await sealWrittenRecordingFiles(store,source,[flv,xml]);
    const rows=files();
    assert.deepEqual(rows.map(r=>r.path).sort(),[source.path,source.xml].sort());
    assert.equal(JSON.parse(rows.find(r=>r.path===source.xml).fingerprint).size,'4');
    // Make the file at the source path a different object while the writer still
    // holds the original handle. A stale writer must not adopt its replacement.
    await fs.rename(source.path,source.path+'.moved');
    await fs.writeFile(source.path,'replacement');
    store.run('DELETE FROM source_file_receipts WHERE path=?',source.path);
    await sealWrittenRecordingFiles(store,source,[flv,null]);
    assert.deepEqual(files().map(r=>r.path),[source.xml]);
  } finally {await flv.close();await xml.close();}
});

test('完成刷盘并关闭写入句柄后，录制器封口凭据仍匹配文件',async t=>{
  const {store,source,files}=await fixture(t);
  const flv=await fs.open(source.path,'wx'),xml=await fs.open(source.xml,'wx+');
  try {
    await flv.writeFile('video');await xml.writeFile('chat');
    await flv.sync();await xml.sync();
    await sealWrittenRecordingFiles(store,source,[flv,xml]);
  } finally {await flv.close();await xml.close();}
  const receipts=new Map(files().map(row=>[row.path,JSON.parse(row.fingerprint)]));
  for (const file of [source.path,source.xml]) {
    const expected=JSON.parse(fingerprint(await fs.stat(file,{bigint:true})));
    const actual=receipts.get(file);
    assert.ok(actual,file);
    for (const name of Object.keys(expected)) assert.equal(actual[name],expected[name],name);
  }
});

test('B站关联同一轮真实开关文件，只有写入者声明且身份不变的对象才能封口',async t=>{
  const {store,source,files}=await fixture(t);
  await fs.writeFile(source.path,'flv');await fs.writeFile(source.xml,'chat');
  const ms=async f=>Number((await fs.stat(f,{bigint:true})).birthtimeNs/1000000n);
  const evt={SessionId:'session',FileOpenTime:new Date().toISOString(),FileSize:3,
    FileCreatedUnixMs:await ms(source.path),DanmakuCreatedUnixMs:await ms(source.xml)};
  const observe=(type,overrides={})=>observeCoreRecordingFiles(store,source,type,{...evt,...overrides});
  await observe('FileClosed');
  assert.deepEqual(files(),[]);
  await observe('FileOpening',{DanmakuCreatedUnixMs:null});
  await observe('FileClosed',{SessionId:'other'});
  assert.deepEqual(files(),[]);
  await observe('FileOpening');
  await fs.rename(source.xml,source.xml+'.moved');
  await fs.writeFile(source.xml,'somebody else');
  await observe('FileClosed');
  assert.deepEqual(files().map(r=>r.path),[source.path]);
  await fs.writeFile(source.path,'a larger change');
  await observe('FileClosed',{FileSize:15});
  assert.equal(JSON.parse(files()[0].fingerprint).size,'3');
});

test('B站无弹幕写入声明的成功录像只登记 FLV；已确认删除后延迟回调不得补领 XML',async t=>{
  const {store,source,session,files}=await fixture(t);
  await fs.writeFile(source.path,'video');await fs.writeFile(source.xml,'notes');
  const ms=async f=>Number((await fs.stat(f,{bigint:true})).birthtimeNs/1000000n);
  const evt={SessionId:'session',FileOpenTime:new Date().toISOString(),FileSize:5,FileCreatedUnixMs:await ms(source.path)};
  await observeCoreRecordingFiles(store,source,'FileOpening',evt);
  await observeCoreRecordingFiles(store,source,'FileClosed',evt);
  assert.deepEqual(files().map(r=>r.path),[source.path]);
  store.run("UPDATE sessions SET status='finished',deleted_at='confirmed' WHERE id=?",session.id);
  const late={...evt,DanmakuCreatedUnixMs:await ms(source.xml)};
  await observeCoreRecordingFiles(store,source,'FileOpening',late);
  await observeCoreRecordingFiles(store,source,'FileClosed',late);
  assert.deepEqual(files().map(r=>r.path),[source.path]);
});


test('B站诊断文本须同时匹配生产者令牌和封口，删除时保留用户文本',async t=>{
  for (const [description,header,report,expected] of [
    ['真实诊断','signed',true,true],['旧版日志','signed',false,false],['同名用户笔记','note',true,false],
  ]) {
    await t.test(description,async t=>{
      const {store,source,session,files}=await fixture(t);
      const logFile=source.path.replace(/\.flv$/,'.txt');
      const token='ae8bdaa0281043b582426d8131c9789a';
      const logBody=header==='signed'?'Caibo-Recorder-Log: '+token+'\nexample':'my personal note';
      await fs.writeFile(source.path,'video');
      await fs.writeFile(logFile,logBody);
      const ms=async f=>Number((await fs.stat(f,{bigint:true})).birthtimeNs/1000000n);
      const event={SessionId:'recording',FileOpenTime:new Date().toISOString(),FileSize:5,FileCreatedUnixMs:await ms(source.path)};
      await observeCoreRecordingFiles(store,source,'FileOpening',event);
      if (report) event.DiagnosticLog={Token:token,FileCreatedUnixMs:await ms(logFile),FileSize:Buffer.byteLength(logBody)};
      await observeCoreRecordingFiles(store,source,'FileClosed',event);
      assert.equal(files().find(r=>r.path===logFile)?.recordingLogToken,expected?token:undefined);
      store.run("UPDATE sessions SET status='finished' WHERE id=?",session.id);
      store.run('UPDATE sources SET closed=2 WHERE id=?',source.id);
      store.confirmDeletion(session.id);
      const result=await store.deleteSession(session.id,true,{batch:true});
      assert.equal(result.pending,false);
      await assert.rejects(fs.stat(source.path),{code:'ENOENT'});
      if (expected) await assert.rejects(fs.stat(logFile),{code:'ENOENT'});
      else assert.equal(await fs.readFile(logFile,'utf8'),logBody);
    });
  }
});

test('B站 XML 暂时被占用且诊断文件拒绝读取时仍然封存原片',async t=>{
  const {store,source,files}=await fixture(t);
  await fs.writeFile(source.path,'video');await fs.writeFile(source.xml,'chat');
  const logFile=source.path.replace(/\.flv$/,'.txt');
  await fs.writeFile(logFile,'note');
  const ms=async f=>Number((await fs.stat(f,{bigint:true})).birthtimeNs/1000000n);
  const event={SessionId:'recording',FileOpenTime:new Date().toISOString(),FileSize:5,FileCreatedUnixMs:await ms(source.path),
    DanmakuCreatedUnixMs:await ms(source.xml),DiagnosticLog:{FileCreatedUnixMs:await ms(logFile),FileSize:4,Token:'a'.repeat(32)}};
  await observeCoreRecordingFiles(store,source,'FileOpening',event);
  const lstat=fs.lstat.bind(fs);
  t.mock.method(fs,'lstat',async(file,...args)=>{
    if (file===source.xml || file===logFile) throw Object.assign(new Error('locked'),{code:file===source.xml?'EBUSY':'EACCES'});
    return lstat(file,...args);
  });
  await observeCoreRecordingFiles(store,source,'FileClosed',event);
  assert.deepEqual(files().map(r=>r.path),[source.path]);
});

test('本机写入的 XML 句柄失效时仍然为独占 FLV 写入登记封口',async t=>{
  const {store,source,files}=await fixture(t);
  const flv=await fs.open(source.path,'wx'),xml=await fs.open(source.xml,'wx+');
  try {
    await flv.writeFile('video');
    await xml.close();
    await sealWrittenRecordingFiles(store,source,[flv,xml]);
    assert.deepEqual(files().map(r=>r.path),[source.path]);
  } finally {await flv.close();await xml.close();}
});

test('B站明确未创建弹幕时不关联同名用户 XML，兼容旧核心的弹幕索引',async t=>{
  for (const [type,created] of [['FileOpening',false],['FileClosed',false],['FileOpening',true],['FileOpening',undefined]]) {
    await t.test(type+' '+String(created),async t=>{
      const {store}=await fixture(t);
      const recorder=new Recorder(store), file=path.join(recorder.directory,'event.flv'),xml=file.replace(/\.flv$/,'.xml');
      t.after(()=>recorder.close());
      await fs.writeFile(file,FLV_HEADER);
      const note='<i><d p="0">同名文本样本</d></i>';
      await fs.writeFile(xml,note);
      const wall=new Date().toISOString(),d={RoomId:81,RelativePath:'event.flv',SessionId:'event',FileOpenTime:wall};
      if (created!==undefined) d.DanmakuFileCreated=created;
      await recorder.event({EventId:'native',EventType:type,EventTimestamp:wall,EventData:d});
      const source=store.get('SELECT * FROM sources WHERE path=?',file);
      assert.equal(source.xml,created===false?'':xml);
      await new Ingestor(store).readDanmaku(source);
      assert.equal(store.messages(source.session).length,created===false?0:1);
      assert.equal(await fs.readFile(xml,'utf8'),note);
    });
  }
});
