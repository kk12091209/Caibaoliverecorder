import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { Store } from '../server/store.js';
import { FLV_HEADER, Ingestor } from '../server/ingest.js';
import { LinkmicIndex } from '../server/linkmic.js';
import { giftEventId } from '../server/gifts.js';

const message = (time, text) => `<d p="${time},1,25,16777215" user="测试">${text}</d>`;
async function setup(t, xml) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-ingest-finalization-'));
  const store = new Store(path.join(root, 'database'));
  const session = store.createSession({ status: 'finished' });
  const source = store.addSource(session.id, path.join(root, 'source.flv'), 0, new Date().toISOString(), true);
  store.run('UPDATE sources SET closed=2,duration=10 WHERE id=?', source.id);
  source.closed = 2;
  if (xml !== undefined) await fs.writeFile(source.xml, xml);
  let now = 0;
  const ingestor = new Ingestor(store, { now: () => now });
  t.after(async () => {
    ingestor.stop(); store.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('bili-ingest-finalization-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, store, session, source, ingestor, advance(value) { now = value; } };
}

test('闭合且读至末尾的 XML 只扫描一次，未自动归档也不会持续打开文件', async t => {
  const { store, session, source, ingestor } = await setup(t, '<i>' + message(1, '已完成') + '</i>');
  const open = fs.open; let opens = 0;
  t.mock.method(fs, 'open', async (file, ...args) => { if (file === source.xml) opens++; return open(file, ...args); });
  await ingestor.tick(); await ingestor.tick(); await ingestor.tick();
  assert.equal(opens, 1);
  assert.equal(store.messages(session.id).length, 1);
  assert.equal(store.session(session.id).archive_status, 'pending');
  assert.equal(ingestor.states.size, 0);
  assert.equal(ingestor.xmlStates.get(source.id).complete, true);
  const restarted = new Ingestor(store);
  await restarted.tick(); await restarted.tick();
  assert.equal(opens, 2);
  assert.equal(store.messages(session.id).length, 1);
});

test('没有闭合尾部的 XML 静默后低频重试，迟到弹幕和最终闭合仍会收齐', async t => {
  const { store, session, source, ingestor, advance } = await setup(t, '<i>' + message(1, '先到'));
  const open = fs.open; let opens = 0;
  t.mock.method(fs, 'open', async (file, ...args) => { if (file === source.xml) opens++; return open(file, ...args); });
  await ingestor.tick(); advance(6000); await ingestor.tick();
  assert.equal(ingestor.xmlStates.get(source.id).complete, false);
  await fs.appendFile(source.xml, message(2, '迟到') + '</i>');
  advance(7000); await ingestor.tick();
  assert.equal(opens, 2);
  advance(36000); await ingestor.tick();
  assert.deepEqual(store.messages(session.id).map(m => m.text), ['先到', '迟到']);
  advance(70000); await ingestor.tick();
  assert.equal(opens, 3);
  assert.equal(ingestor.xmlStates.get(source.id).complete, true);
});

test('录制结束后才出现的 XML 不会因早先文件不存在而永久遗漏', async t => {
  const { store, session, source, ingestor, advance } = await setup(t);
  await ingestor.tick(); advance(6000); await ingestor.tick();
  assert.equal(ingestor.xmlStates.get(source.id).complete, false);
  await fs.writeFile(source.xml, '<i>' + message(3, '稍晚生成的弹幕文件') + '</i>');
  advance(36000); await ingestor.tick();
  assert.equal(store.messages(session.id)[0].text, '稍晚生成的弹幕文件');
  assert.equal(ingestor.xmlStates.get(source.id).complete, true);
});

test('超过单次 4 MiB 的历史 XML 继续快速排空，不能提前按完成封存', async t => {
  const filler = `<gift ts="1">${'x'.repeat(24000)}</gift>`;
  const xml = '<i>' + message(1, '开始') + filler.repeat(190) + message(9, '末尾') + '</i>';
  assert.ok(Buffer.byteLength(xml) > 4 * 1024 * 1024);
  const { store, session, source, ingestor, advance } = await setup(t, xml);
  await ingestor.tick();
  assert.equal(ingestor.xmlStates.get(source.id).complete, false);
  assert.equal(ingestor.xmlStates.get(source.id).nextCheck, 0);
  assert.deepEqual(store.messages(session.id).map(m => m.text), ['开始']);
  advance(6000); await ingestor.tick();
  assert.deepEqual(store.messages(session.id).map(m => m.text), ['开始', '末尾']);
  assert.equal(ingestor.xmlStates.get(source.id).complete, true);
});

test('XML 读取期间素材被删除，不会在删除事务之后重新插入弹幕', async t => {
  const { store, session, source, ingestor } = await setup(t, '<i>' + message(1, '不应复活') + '</i>');
  const open = fs.open; let deletedDuringRead = false;
  t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === source.xml) {
      const read = handle.read.bind(handle);
      handle.read = async (...readArgs) => {
        const result = await read(...readArgs);
        store.run("UPDATE sessions SET deleted_at='deleted',purge_started_at='deleted' WHERE id=?", session.id);
        store.run('DELETE FROM danmaku WHERE session=?', session.id);
        deletedDuringRead = true;
        return result;
      };
    }
    return handle;
  });
  await ingestor.tick();
  assert.equal(deletedDuringRead, true);
  assert.equal(store.messages(session.id).length, 0);
  assert.equal(store.get('SELECT xmlpos FROM sources WHERE id=?', source.id).xmlpos, 0);
  assert.equal(ingestor.xmlStates.get(source.id).complete, false);
  await ingestor.readDanmaku(source);
  assert.equal(store.messages(session.id).length, 0);
});

test('中文、表情和混合事件的字节 ID 与重启后的续读游标一致', async t => {
  const first = message(1, '头条🌟'), second = message(2, '第二条'), third = message(3, '尾条');
  const gift = '<gift ts="2" user="送礼" giftname="花" giftcount="2"/>', density = '<density ts="2" count="7" kept="6"/>';
  const prefix = '<i>说明🌱'+first+density+gift+second;
  const { store, session, source, ingestor } = await setup(t, prefix);
  await ingestor.tick();
  const xml = prefix+'说明🐉'+third+'</i>';
  await fs.appendFile(source.xml, xml.slice(prefix.length));
  const restarted = new Ingestor(store); await restarted.tick();
  const bytes = Buffer.from(xml);
  const expected = [first,second,third].map(tag => createHash('sha256')
    .update(source.id+':'+bytes.indexOf(Buffer.from(tag))).digest('hex').slice(0,32));
  assert.deepEqual(store.messages(session.id).map(row => row.id), expected);
  assert.equal(store.get('SELECT id FROM gift_events').id, giftEventId('gift',{},source,bytes.indexOf(Buffer.from(gift))));
  assert.equal(store.get('SELECT xmlpos FROM sources WHERE id=?',source.id).xmlpos, bytes.length-4);
  restarted.stop();
});

test('正在录制、刚封口和迟到 XML 优先处理，已完成的历史只在低频对账时发现', async t => {
  const { root, store, session, source, ingestor, advance } = await setup(t, '<i></i>');
  const active = store.addSource(session.id,path.join(root,'active.flv'));
  await fs.writeFile(active.path,FLV_HEADER);
  await fs.writeFile(active.xml,'<i>'+message(1,'录制中'));
  for (let i=0; i<20; i++) {
    const past=store.addSource(session.id,path.join(root,'past-'+i+'.flv'));
    store.run('UPDATE sources SET closed=2 WHERE id=?',past.id);
    await fs.writeFile(past.xml,'<i></i>');
  }
  const visited=[];
  const read=ingestor.readDanmaku.bind(ingestor);
  t.mock.method(ingestor,'readDanmaku',async row=>{ visited.push(row.id);return read(row); });
  await ingestor.tick();
  assert.equal(visited[0],active.id); assert.ok(visited.length<=5);
  store.run('UPDATE sources SET closed=1 WHERE id=?',active.id);
  await ingestor.tick();
  await fs.appendFile(active.xml,message(2,'封口后追加')+'</i>');
  await ingestor.tick();
  assert.deepEqual(store.messages(session.id).map(row=>row.text),['录制中','封口后追加']);
  for (let i=0; i<8; i++) await ingestor.tick();
  visited.length=0; await ingestor.tick(); assert.deepEqual(visited,[]);
  const late=store.addSource(session.id,path.join(root,'import.flv'));
  store.run('UPDATE sources SET closed=2 WHERE id=?',late.id);
  await fs.writeFile(late.xml,'<i>'+message(3,'外部补录')+'</i>');
  advance(30001); await ingestor.tick();
  assert.deepEqual(visited,[late.id]); assert.equal(ingestor.xmlStates.get(source.id).complete,true);
  store.run('UPDATE sources SET closed=0 WHERE id=?',active.id);
  await fs.writeFile(active.xml,'<i>'+message(1,'录制中')+message(2,'封口后追加')+message(4,'重新打开'));
  await ingestor.tick();
  assert.equal(ingestor.xmlStates.get(active.id).complete,false);
  assert.equal(store.messages(session.id).at(-1).text,'重新打开');
});

test('连麦索引轮转已选择场次的各个原片，并跳过删除的场次', async t => {
  const { root, store, session, source, ingestor } = await setup(t,'<i></i>');
  const other = store.addSource(session.id,path.join(root,'other.flv'));
  store.run('UPDATE sources SET closed=2 WHERE id=?',other.id);
  const unrelated=store.createSession(), ignored=store.addSource(unrelated.id,path.join(root,'ignore.flv'));
  store.run('UPDATE sources SET closed=2 WHERE id=?',ignored.id);
  const linkmic=new LinkmicIndex(store), visited=[];store.linkmic=linkmic;
  t.mock.method(linkmic,'scan',async row=>{visited.push(row.id);return false;});
  await ingestor.tick(); assert.deepEqual(visited,[]);
  linkmic.request(session.id);
  await ingestor.tick(); await ingestor.tick(); await ingestor.tick();
  assert.deepEqual(new Set(visited),new Set([source.id,other.id]));assert.equal(visited[0],visited[2]);
  store.run("UPDATE sessions SET deleted_at='deleted' WHERE id=?",session.id);
  visited.length=0; await ingestor.tick(); assert.deepEqual(visited,[]);
});

test('large chat reads yield at complete records and resume after an injected mid-read rollback',async t=>{
  const rows=Array.from({length:1700},(_,i)=>message(i,'测试🌟'+i));
  const huge='<gift ts="120">'+('天'.repeat(80000))+'</gift>';
  const text='<i>'+rows.slice(0,512).join('')+huge+rows.slice(512).join('')+'</i>';
  const {store,source,ingestor}=await setup(t,text);
  store.db.exec(`CREATE TEMP TRIGGER stop_chat BEFORE INSERT ON danmaku WHEN NEW.text='测试🌟800'
    BEGIN SELECT RAISE(ABORT,'simulated index error'); END;`);
  await assert.rejects(ingestor.readDanmaku(source),/simulated index error/);
  const before=store.get('SELECT xmlpos FROM sources WHERE id=?',source.id).xmlpos;
  assert.ok(before>0&&before<Buffer.byteLength(text)-4);
  assert.equal(store.get('SELECT pos FROM sender_index_sources WHERE source=?',source.id).pos,before);
  assert.equal(store.get('SELECT pos FROM gift_sender_index_sources WHERE source=?',source.id).pos,before);
  assert.equal(ingestor.xmlStates.get(source.id).complete,false);
  store.db.exec('DROP TRIGGER stop_chat');
  const resumed=new Ingestor(store);
  await resumed.readDanmaku(source);
  assert.equal(resumed.xmlStates.get(source.id).complete,true);
  assert.equal(store.get('SELECT xmlpos FROM sources WHERE id=?',source.id).xmlpos,Buffer.byteLength(text)-4);
  assert.equal(store.get('SELECT COUNT(*) AS count FROM danmaku').count,rows.length);
  const bytes=Buffer.from(text);
  for(const i of [0,510,511,512,513,800,1699]){
    const id=createHash('sha256').update(source.id+':'+bytes.indexOf(Buffer.from(rows[i]))).digest('hex').slice(0,32);
    assert.equal(store.get('SELECT text FROM danmaku WHERE id=?',id).text,'测试🌟'+i);
  }
  assert.equal(await fs.readFile(source.xml,'utf8'),text);
  resumed.stop();
});

test('an asynchronous delete between batches stops the remaining import before it can repopulate the session',async t=>{
  const xml='<i>'+Array.from({length:1600},(_,i)=>message(i,'批量消息'+i)).join('')+'</i>';
  const {ingestor,store,session,source}=await setup(t,xml);
  const transaction=store.transaction.bind(store);
  let removed=false;
  store.transaction=fn=>{
    const res=transaction(fn);
    if(!removed) setImmediate(()=>{
      removed=true;
      store.run("UPDATE sessions SET deleted_at='deleted' WHERE id=?",session.id);
      store.run('DELETE FROM danmaku WHERE session=?',session.id);
    });
    return res;
  };
  await ingestor.readDanmaku(source);
  assert.ok(removed);
  assert.equal(store.get('SELECT COUNT(*) n FROM danmaku').n,0);
  assert.equal(ingestor.xmlStates.get(source.id).complete,false);
});

test('a recovering archive shares the turn with a live recording and a long XML event never stalls the cursor',async t=>{
  const {store,session,ingestor,root,source}=await setup(t,'<i>'+message(0,'归档')+'</i>');
  const first=store.addSource(session.id,path.join(root,'room-a.flv'));
  const second=store.addSource(session.id,path.join(root,'room-b.flv'));
  await Promise.all([first,second].map(row=>fs.writeFile(row.path,FLV_HEADER)));
  const body='<i>'+Array.from({length:4800},(_,i)=>message(i,'多字节标记🐼'+i)).join('')+
    '<gift ts="8000">'+('甲'.repeat(70000))+'</gift>'+message(5000,'末条');
  await fs.writeFile(first.xml,body);
  await fs.writeFile(second.xml,'<i>'+message(3,'另一房间'));
  const positions=[];
  const index=ingestor.indexChatBatch.bind(ingestor);
  t.mock.method(ingestor,'indexChatBatch', (row,...args)=>{
    const pos=index(row,...args);
    positions.push({id:row.id,pos});return pos;
  });
  await ingestor.tick();
  for (let i=0;i<20 && store.get('SELECT xmlpos FROM sources WHERE id=?',first.id).xmlpos<Buffer.byteLength(body);i++)
    await ingestor.tick();
  const aEnd=positions.findIndex(row=>row.id===first.id && row.pos===Buffer.byteLength(body));
  assert.ok(aEnd>0);
  for(const row of [second,source]){
    const at=positions.findIndex(x=>x.id===row.id);
    assert.ok(at>=0&&at<aEnd);
  }
  assert.equal(store.get('SELECT COUNT(*) n FROM danmaku WHERE source=?',first.id).n,4801);
  assert.equal(store.get('SELECT COUNT(*) n FROM danmaku WHERE source=?',second.id).n,1);
  assert.equal(store.get('SELECT COUNT(*) n FROM danmaku WHERE source=?',source.id).n,1);
});

test('after restart a pending gap and its siblings are checked before cold history',async t=>{
  const {root,store,ingestor}=await setup(t,'<i></i>');
  const archive=store.createSession({status:'finished'});
  for(let i=0;i<30;i++){
    const old=store.addSource(archive.id,path.join(root,'archived-'+i+'.flv'));
    store.run('UPDATE sources SET closed=2 WHERE id=?',old.id);
  }
  const waiting=store.createSession({status:'waiting',room:123});
  const a=store.addSource(waiting.id,path.join(root,'early.flv'));
  const b=store.addSource(waiting.id,path.join(root,'late.flv'),5);
  store.run('UPDATE sources SET closed=2 WHERE session=?',waiting.id);
  store.run("INSERT INTO danmaku VALUES('gap',?,?,4,'u','g','cb-gap','1')",waiting.id,a.id);
  store.run("INSERT INTO bili_chat_cleanup VALUES('gap',?,4)",waiting.id);
  const visited=[];
  t.mock.method(ingestor,'readDanmaku',async row=>{visited.push(row.id);});
  await ingestor.tick();
  assert.deepEqual(new Set(visited.slice(0,2)),new Set([a.id,b.id]));
  assert.equal(visited.length,4);
});
