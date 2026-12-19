import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../server/store.js';
import {Ingestor} from '../server/ingest.js';

async function fixture(t){
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'sender-cursors-'));
  const store=new Store(root),session=store.createSession().id;
  const source=store.addSource(session,path.join(root,'source.flv'));
  const ingest=new Ingestor(store);
  t.after(async()=>{if(!store.closed)store.close();await fs.rm(root,{recursive:true,force:true});});
  return {root,store,source,session,read:()=>ingest.readDanmaku(source)};
}
function cursors(store,source){
  const row=store.get(`SELECT s.xmlpos,c.pos AS chat,g.pos AS gifts FROM sources s
    LEFT JOIN sender_index_sources c ON c.source=s.id LEFT JOIN gift_sender_index_sources g ON g.source=s.id
    WHERE s.id=?`,source.id);
  return [row.xmlpos,row.chat,row.gifts];
}
const d=(time,uid)=>`<d p="${time},1,25,0,0,0,${uid},0" user="小星🌟">你好🙂${uid}</d>`;
const gift=(time,uid)=>`<gift ts="${time}" uid="${uid}" giftname="花花🌸"/>`;
const digest=text=>createHash('sha256').update(text).digest('hex').slice(0,32);
const senderIds=store=>store.all('SELECT platform,uid FROM danmaku_senders JOIN danmaku ON message=id ORDER BY time').map(m=>[m.platform,m.uid]);
const giftIds=store=>store.all('SELECT sender_uid FROM gift_events ORDER BY time').map(g=>g.sender_uid);

test('new XML commits both sender cursors at complete UTF-8 boundaries; prepared sources need no file reads after restart',async t=>{
  const {root,store,source,session,read}=await fixture(t);
  const settings=t.mock.method(store,'setting');
  const first='<i>主播🎙️\r\n'+d(1,101)+'\n<density ts="1" count="60" kept="1"/>'+gift(2,202);
  const second='\n<sc ts="3" uid="303" price="9">谢谢🎉</sc>'+d(4,404);
  const tail=Buffer.from(second);
  const split=tail.indexOf('🎉')+2;
  await fs.writeFile(source.xml,Buffer.concat([Buffer.from(first),tail.subarray(0,split)]));
  await read();
  assert.deepEqual(cursors(store,source),Array(3).fill(Buffer.byteLength(first)));
  assert.deepEqual(giftIds(store),['202']);
  await fs.appendFile(source.xml,Buffer.concat([tail.subarray(split),Buffer.from('</i>')]));
  await read();
  const complete=Buffer.byteLength(first+second);
  assert.deepEqual(cursors(store,source),[complete,complete,complete]);
  assert.deepEqual(senderIds(store),[['bilibili','101'],['bilibili','404']]);
  assert.deepEqual(giftIds(store),['202','303']);
  assert.equal(store.get('SELECT extra FROM danmaku_density').extra,59);
  assert.equal(settings.mock.calls.filter(c=>c.arguments[0].endsWith('-session:'+session)).length,2);
  const file=Buffer.from(first+second);
  assert.equal(store.get('SELECT id FROM danmaku WHERE time=4').id,digest(source.id+':'+file.indexOf(d(4,404))));
  assert.equal(store.get("SELECT id FROM gift_events WHERE type='sc'").id,digest(source.id+':sc:'+file.indexOf('<sc ')));
  store.close();
  const reopened=new Store(root);
  try{
    const open=t.mock.method(fs,'open');
    await reopened.senders.prepare(session);
    await reopened.senders.prepare(session,true);
    assert.equal(open.mock.calls.length,0);
    assert.deepEqual(cursors(reopened,source),[complete,complete,complete]);
  }finally{reopened.close();}
});

test('old missing and partial cursors cannot skip gaps when more messages arrive; a UID query repairs both in one pass',async t=>{
  const {store,session,source,read}=await fixture(t);
  const prefix='<i>开场🥳'+gift(1,11);
  const history=prefix+d(2,22)+gift(3,33)+'<guard ts="4" uid="44" level="3"/>';
  await fs.writeFile(source.xml,history);
  await read();
  store.run('DELETE FROM sender_index_sources');
  store.run('DELETE FROM danmaku_senders');
  store.run('UPDATE gift_sender_index_sources SET pos=?',Buffer.byteLength(prefix));
  store.run("UPDATE gift_events SET sender_uid='' WHERE time>1");
  const more='📌'+d(5,55)+gift(6,66);
  await fs.appendFile(source.xml,more);
  await read();
  const end=Buffer.byteLength(history+more);
  assert.deepEqual(cursors(store,source),[end,null,Buffer.byteLength(prefix)]);
  assert.deepEqual(senderIds(store),[['bilibili','55']]);
  assert.deepEqual(giftIds(store),['11','','','66']);
  const open=t.mock.method(fs,'open');
  await Promise.all([store.senders.prepare(session,true),store.senders.prepare(session),store.senders.prepare(session,true)]);
  assert.equal(open.mock.calls.length,1);
  assert.deepEqual(cursors(store,source),[end,end,end]);
  assert.deepEqual(senderIds(store),[['bilibili','22'],['bilibili','55']]);
  assert.deepEqual(giftIds(store),['11','33','44','66']);
  await store.senders.prepare(session,true);
  assert.equal(open.mock.calls.length,1);
});

test('ordinary chat backfill leaves gift-only gaps untouched, including a long UTF-8 header',async t=>{
  const {store,source,session,read}=await fixture(t);
  const header='<i><!--'+ '星'.repeat(90000)+'-->';
  const xhs='a12345678901234567890123';
  const content=header+'<d ts="1" platform="douyin" sender_id="12">中文</d>'+
    `<d ts="2" platform="xiaohongshu" sender_id="${xhs}">你好⭐️</d>`+d(3,34)+gift(4,45);
  await fs.writeFile(source.xml,content);
  await read();
  store.run('DELETE FROM sender_index_sources');
  store.run('DELETE FROM gift_sender_index_sources');
  store.run('DELETE FROM danmaku_senders');
  store.run("UPDATE gift_events SET sender_uid=''");
  const open=t.mock.method(fs,'open');
  await store.senders.prepare(session);
  await store.senders.prepare(session);
  const end=Buffer.byteLength(content);
  assert.equal(open.mock.calls.length,1);
  assert.deepEqual(cursors(store,source),[end,end,null]);
  assert.deepEqual(senderIds(store),[['douyin','12'],['xiaohongshu',xhs],['bilibili','34']]);
  assert.deepEqual(giftIds(store),['']);
  await store.senders.prepare(session,true);
  assert.equal(open.mock.calls.length,2);
  assert.deepEqual(giftIds(store),['45']);
  assert.deepEqual(cursors(store,source),[end,end,end]);
});

test('backfill resumes across batches, including a split emoji and a second cursor starting mid-batch',async t=>{
  const {store,source,session,read}=await fixture(t);
  const start='<i>'+d(1,11)+'<!--';
  const first=start+'x'.repeat(256*1024-Buffer.byteLength(start)-2)+'🌷-->'+gift(2,22);
  const gap='<!--'+'中文'.repeat(26000)+'-->';
  const second=gap+d(3,33)+gift(4,44);
  const content=first+second+gap+d(5,55)+gift(6,66);
  await fs.writeFile(source.xml,content);
  await read();
  store.run('DELETE FROM sender_index_sources');
  store.run('DELETE FROM danmaku_senders');
  store.run('UPDATE gift_sender_index_sources SET pos=?',Buffer.byteLength(first));
  store.run("UPDATE gift_events SET sender_uid='' WHERE time>2");
  const settings=t.mock.method(store,'setting');
  await store.senders.prepare(session,true);
  assert.equal(settings.mock.calls.filter(c=>c.arguments[0].endsWith('-session:'+session)).length,2);
  assert.deepEqual(senderIds(store),[['bilibili','11'],['bilibili','33'],['bilibili','55']]);
  assert.deepEqual(giftIds(store),['22','44','66']);
  assert.deepEqual(cursors(store,source),Array(3).fill(Buffer.byteLength(content)));
});

test('a failed sender cursor write rolls back the entire ingestion batch and allows a clean retry',async t=>{
  const {store,source,read}=await fixture(t);
  const first='<i>'+d(1,11);
  await fs.writeFile(source.xml,first);
  await read();
  const second=d(2,22)+gift(3,33)+'<density ts="2" count="11" kept="1"/>';
  await fs.appendFile(source.xml,second);
  store.db.exec("CREATE TEMP TRIGGER fail_cursor BEFORE UPDATE ON gift_sender_index_sources BEGIN SELECT RAISE(ABORT,'cursor failure'); END");
  await assert.rejects(read(),/cursor failure/);
  assert.deepEqual(cursors(store,source),Array(3).fill(Buffer.byteLength(first)));
  assert.deepEqual(senderIds(store),[['bilibili','11']]);
  assert.deepEqual(giftIds(store),[]);
  assert.equal(store.get('SELECT COUNT(*) n FROM danmaku_density').n,0);
  store.db.exec('DROP TRIGGER fail_cursor');
  await read();
  assert.deepEqual(cursors(store,source),Array(3).fill(Buffer.byteLength(first+second)));
  assert.deepEqual(senderIds(store),[['bilibili','11'],['bilibili','22']]);
  assert.deepEqual(giftIds(store),['33']);
  assert.equal(store.get('SELECT extra FROM danmaku_density').extra,10);
});

test('rate limits and XML replay never create an orphan or lose the sender on an existing message',async t=>{
  const {store,source,read}=await fixture(t);
  store.setting('danmaku-per-second',1);
  const lottery=d(2,22).replace('<d ','<d lottery="anchor:42" ');
  const text='<i>'+d(1,11)+d(1,12)+d(3,0)+lottery+'</i>';
  await fs.writeFile(source.xml,text);
  await read();
  const senders=()=>store.all('SELECT uid FROM danmaku_senders ORDER BY uid').map(row=>row.uid);
  assert.deepEqual(senders(),['11','22']);
  store.run("DELETE FROM danmaku_senders WHERE uid='11'");
  store.run('UPDATE sources SET xmlpos=0 WHERE id=?',source.id);
  await new Ingestor(store).readDanmaku(source);
  assert.deepEqual(senders(),['11','22']);
  assert.equal(store.get('SELECT count(*) n FROM danmaku').n,3);
  const tags=store.all("SELECT uid FROM danmaku_filters JOIN danmaku_senders USING(message) WHERE reason='lottery'");
  assert.deepEqual(tags.map(row=>row.uid),['22']);
  assert.deepEqual(store.all('PRAGMA foreign_key_check'),[]);
});
