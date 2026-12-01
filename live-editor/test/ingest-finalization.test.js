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
