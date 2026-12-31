import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../server/store.js';
import {Ingestor} from '../server/ingest.js';
import {recordingFileReceipts,observeCoreRecordingFiles,sealDeferredRecordingXml} from '../server/recording-file-receipts.js';
import {matchesIndexedChat,recordIndexedXml,recoverInterruptedFiles} from '../server/interrupted-recording-receipts.js';
import {BackgroundPreparation} from '../server/background-preparation.js';

async function setup(t,{closedAtOpening=false}={}) {
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-bridged-xml-')));
  const state={store:new Store(root)};
  t.after(async()=>{state.store.close();await fs.rm(root,{recursive:true,force:true});});
  const dir=path.join(root,'originals','142');
  await fs.mkdir(dir,{recursive:true});
  const wall=new Date().toISOString(), session=state.store.createSession({room:142,created:wall});
  const source=state.store.addSource(session.id,path.join(dir,'part.flv'),0,wall);
  const header=`<i><BililiveRecorderRecordInfo cbclock="1" roomid="142" start_time="${wall}" />`;
  await fs.writeFile(source.path,'video');
  await fs.writeFile(source.xml,header+(closedAtOpening?'</i>':''));
  const created=async file=>Number((await fs.stat(file,{bigint:true})).birthtimeNs/1000000n);
  const event={SessionId:'core-task',FileOpenTime:wall,FileSize:5,FileCreatedUnixMs:await created(source.path),
    DanmakuFileCreated:true,DanmakuCreatedUnixMs:await created(source.xml)};
  await observeCoreRecordingFiles(state.store,source,'FileOpening',event);
  const close=async()=>{
    await observeCoreRecordingFiles(state.store,source,'FileClosed',event);
    state.store.run('UPDATE sources SET closed=2,duration=2 WHERE id=?',source.id);
  };
  const read=()=>state.ingestor.readDanmaku(state.store.get('SELECT * FROM sources WHERE id=?',source.id));
  const receipt=()=>recordingFileReceipts(state.store,session.id).find(x=>x.path===source.xml);
  const reopen=()=>{state.store.close();state.store=new Store(root);state.ingestor=new Ingestor(state.store);};
  state.ingestor=new Ingestor(state.store);
  return Object.assign(state,{root,session,source,header,close,read,receipt,reopen});
}

test('跨页核验弹幕时释放 SQLite 游标，预处理退出不与尾部文件读取互锁',async t=>{
  const f=await setup(t);
  const {source,session,store}=f;
  const parts=Array.from({length:265},(_,i)=>Buffer.from((i?'':f.header)+'<d p="1">弹幕'+i+'</d>'));
  await fs.writeFile(source.xml,Buffer.concat([...parts,Buffer.from('</i>')]));
  const file=await fs.open(source.xml,'r');
  const prep=new BackgroundPreparation(store,{});
  try {
    const stat=await file.stat({bigint:true});
    let offset=0;
    const offsets=[];
    store.transaction(()=>{
      for (const part of parts) {
        offsets.push(offset);
        recordIndexedXml(store,source,stat,offset,part);
        offset+=part.length;
      }
      store.run('UPDATE sources SET xmlpos=? WHERE id=?',offset,source.id);
    });
    assert.equal(store.get('SELECT COUNT(*) n FROM interrupted_xml_ranges WHERE source=? AND start>=0',source.id).n,parts.length);
    await f.close();
    const row={...source,xmlpos:offset};
    store.db.exec('CREATE TEMP TABLE receipt_probe(n)');
    let reads=0;
    const reader={async read(...args){
      if (++reads===2) {
        await prep.close();
        // A live SQLite statement would still lock even unrelated DDL here.
        store.db.exec('DROP TABLE temp.receipt_probe');
      }
      return file.read(...args);
    }};
    assert.equal(await matchesIndexedChat(store,row,reader,stat,session,null,{requireClock:true}),true);
    assert.equal(reads,parts.length+2);
    const patch=offsets[127]+1;
    store.run('INSERT INTO interrupted_xml_ranges VALUES(?,?,?,?)',source.id,patch,patch+1,'unexpected');
    assert.equal(await matchesIndexedChat(store,row,file,stat,session),false);
    store.run('DELETE FROM interrupted_xml_ranges WHERE source=? AND start=?',source.id,patch);
    store.run('UPDATE interrupted_xml_ranges SET sha256=? WHERE source=? AND start=?','changed',source.id,offsets[260]);
    assert.equal(await matchesIndexedChat(store,row,file,stat,session),false);
    assert.equal(f.receipt(),undefined);
  } finally { await file.close();await prep.close(); }
});

test('同场下播的 XML 最终校验与关闭预处理并发时只封存一次',async t=>{
  const f=await setup(t);
  const prep=new BackgroundPreparation(f.store,{});
  await fs.appendFile(f.source.xml,'<d p="1.4">good</d>');
  await f.read();
  await f.close();
  await fs.appendFile(f.source.xml,'</i>');
  const handle=await fs.open(f.source.xml,'r');
  try {
    const read=handle.read.bind(handle);
    let calls=0;
    handle.read=async(...args)=>{
      if (++calls===2) await prep.close();
      return read(...args);
    };
    const stat=await handle.stat({bigint:true});
    const seal=()=>sealDeferredRecordingXml(f.store,f.source,stat,handle);
    assert.equal(await seal(),true);
    assert.ok(calls>=2 && prep.closed);
    const proof=f.receipt().fingerprint;
    assert.ok(JSON.parse(proof).contentProof.sha256);
    assert.equal(await seal(),false);
    assert.equal(f.receipt().fingerprint,proof);
    assert.equal(f.store.get('SELECT COUNT(*) n FROM interrupted_xml_ranges WHERE source=?',f.source.id).n,0);
  } finally { await handle.close();await prep.close(); }
});

test('B站换线关片后继续索引同一 XML，重启并收到真正收尾后才封存',async t=>{
  const f=await setup(t),{source,session}=f;
  await fs.appendFile(source.xml,'<d p="1">first</d>');
  await f.read();await f.close();await f.read();
  assert.deepEqual(recordingFileReceipts(f.store,session.id).map(row=>row.path),[source.path]);
  const stat=await fs.stat(source.xml,{bigint:true});
  const entry={file:source.xml,...stat};
  assert.equal((await recoverInterruptedFiles(f.store,session,{files:[entry]})).size,0);
  const late='<cbclock at="1.5" input="2" output="1.5" reliable="1"/><d p="3" cb="gap">late</d>';
  await fs.appendFile(source.xml,late);await f.read();
  assert.equal(f.receipt(),undefined);
  f.reopen();
  await fs.appendFile(source.xml,'\n</i>');await f.read();
  const proof=JSON.parse(f.receipt().fingerprint);
  assert.equal(Number(proof.size),(await fs.stat(source.xml)).size);
  assert.ok(proof.contentProof.sha256);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM interrupted_xml_ranges WHERE source=?',source.id).n,0);
});

test('B站无消息桥接仍需等待完整的 </i>，早到的封存请求不生效',async t=>{
  const f=await setup(t),{source}=f;
  await f.close();
  const handle=await fs.open(source.xml,'r');
  try {
    assert.equal(await sealDeferredRecordingXml(f.store,source,await handle.stat({bigint:true}),handle),false);
  } finally {await handle.close();}
  assert.equal(f.receipt(),undefined);
  await fs.appendFile(source.xml,'\n</i>');await f.read();
  assert.equal(Number(JSON.parse(f.receipt().fingerprint).size),(await fs.stat(source.xml)).size);
});

test('直播结束的索引先于 FileClosed 完成时，重查已闭合的 XML',async t=>{
  const f=await setup(t),{source}=f;
  await fs.appendFile(source.xml,'<d p="1.2">ok</d></i>');
  f.store.run('UPDATE sources SET closed=2 WHERE id=?',source.id);
  await f.read();
  assert.equal(f.ingestor.xmlStates.get(source.id).complete,true);
  assert.equal(f.receipt(),undefined);
  await f.close();
  assert.ok(f.ingestor.pendingXml.has(source.id));
  await f.ingestor.tick();
  assert.equal(f.ingestor.xmlStates.get(source.id).complete,true);
  assert.ok(f.receipt());
});

test('短片无弹幕且头部凭据已经覆盖闭合标签时仍能识别原件',async t=>{
  const f=await setup(t,{closedAtOpening:true});
  await f.close();await f.read();
  assert.ok(f.receipt());
});

for (const change of ['replace','rewrite','hardlink','deleted','extra-note']) {
  test('桥接 XML 不得补领替换、编辑或已确认删除的文件 '+change,async t=>{
    const f=await setup(t),{source}=f;
    const first='<d p="1">first</d>';
    await fs.appendFile(source.xml,first);await f.read();await f.close();
    if (change==='replace') {
      await fs.rename(source.xml,source.xml+'.old');
      await fs.writeFile(source.xml,f.header+first);
    } else if (change==='rewrite') {
      await fs.writeFile(source.xml,f.header+first.replace('first','other'));
    } else if (change==='hardlink') {
      await fs.link(source.xml,source.xml+'.other');
    } else if (change==='extra-note') {
      await fs.appendFile(source.xml,'user note');
    } else {
      f.store.run("UPDATE sessions SET deleted_at='confirmed' WHERE id=?",source.session);
    }
    await fs.appendFile(source.xml,'</i>');await f.read();
    assert.equal(f.receipt(),undefined);
    assert.ok((await fs.readFile(source.xml,'utf8')).endsWith('</i>'));
  });
}
