import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../server/store.js';
import {createHash} from 'node:crypto';
import {Ingestor} from '../server/ingest.js';
import {biliProjectionWindow} from '../server/bili-chat-sync.js';
import {layoutComments} from '../server/render-plan.js';
import {chatEventTime,chatMessageId,clockedTime,xmlAttributes} from '../server/chat-xml.js';

const anchor = (at, out=at, input=at, ok=1) =>
  `<cbclock at="${at}" input="${input}" output="${out}" reliable="${ok}"/>`;
const message = (at,text,stamp=0,cb='1') =>
  `<d p="${at},1,25,16777215,${stamp},0,14,0" cb="${cb}" user="测试">${text}</d>`;
const header='<i><BililiveRecorderRecordInfo cbclock="1" roomid="123"/>';
const base=[0,1,2].map(x=>anchor(x)).join('');

test('clocked XML attributes preserve empty names, escapes, original field order and extended records',()=>{
  const p='2.150,1,25,16777215,0,0,14,0';
  for (const [input,expected] of [
    [`p="${p}" cb="1" user="观众 &amp; &#x1F642;"`,{p,cb:'1',user:'观众 & 🙂'}],
    [`cb="gap" p="${p}"`,{cb:'gap',p}],
    ['p="" cb="1" user=""',{p:'',cb:'1',user:''}],
    ['cb="1" p="&#49;,1" user="&quot;A&quot;"',{cb:'1',p:'1,1',user:'"A"'}],
    [`p="${p}" cb="1" user="a" lottery="anchor:9"`,{p,cb:'1',user:'a',lottery:'anchor:9'}],
    [`p="${p}" cb="1" platform="douyin" sender_id="7"`,{p,cb:'1',platform:'douyin',sender_id:'7'}],
    [`p="${p}" cb="1" cb="gap"`,{p,cb:'gap'}],
    [` user="a"  p="${p}"\ncb="1"`,{user:'a',p,cb:'1'}]
  ]) assert.equal(JSON.stringify(xmlAttributes(input)),JSON.stringify(expected));
});

test('the clock scan reads only canonical receipts and agrees with the full parser',()=>{
  for(const p of ['2&#44;1','3.75',',1','','bad,1','&#49;.25,1','1e309']){
    for(const fields of [`cb="1" p="${p}"`,`p="${p}" cb="gap" user="名字 &amp; 🙂"`])
      assert.equal(clockedTime(fields,10),chatEventTime(xmlAttributes(fields),10));
  }
  for(const fields of ['p="1" cb="1" platform="douyin"','p=",1" ts="4"','ts="5"','cb="1" p="2" p="3"'])
    assert.equal(clockedTime(fields,10),undefined);
});

test('large live clock scans preserve complete-record offsets and hashes across arbitrary UTF-8 slices',()=>{
  const store={get:()=>null},source={id:'window-test',start:1234};
  const input=header+base+message(2.3,'中文🎥 &amp; 测试')+'\r\n'+anchor(3)+message(3.4,'多字节')+anchor(4);
  for (const text of [input,input+message(7,'很长'.repeat(40000))+anchor(8),
    input+'<d cb="1" p="5"><sc ts="6">内层</sc>外层</d>'+anchor(7),
    input+'<d cb="1" p="8">未写完']) {
    const raw=Buffer.from(text);
    for(const size of [9,67,127,239,65536]) {
      for(const later of [size,Math.floor(.8*size)]) {
        const expected=biliProjectionWindow(store,source,text,false,raw,size,later);
        assert.deepEqual(biliProjectionWindow(store,source,undefined,false,raw,size,later),expected);
      }
    }
  }
});

async function setup(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-clock-'));
  const f={root,now:0};
  f.open=()=>{
    f.store=new Store(root);
    f.ingest=new Ingestor(f.store,{now:()=>f.now,xmlRetryMs:1000});
  };
  f.close=()=>{f.ingest.stop();f.store.close();};
  f.open();
  t.after(async()=>{f.close();await fs.rm(root,{recursive:true,force:true});});
  const wall='2026-12-17T14:04:11.319Z';
  f.session=f.store.createSession({room:123,created:wall});
  f.source=f.store.addSource(f.session.id,path.join(root,'part.flv'),10,wall);
  f.add=async text=>{
    if(text)await fs.appendFile(f.source.xml,text);
    await f.ingest.readDanmaku(f.store.get('SELECT * FROM sources WHERE id=?',f.source.id));
  };
  f.seal=duration=>f.store.run('UPDATE sources SET closed=2,duration=? WHERE id=?',duration,f.source.id);
  f.rows=()=>f.store.all('SELECT * FROM danmaku ORDER BY rowid');
  f.wait=()=>f.store.get('SELECT COUNT(*) n FROM bili_chat_wait').n;
  return f;
}

test('independent XML imports lay out ties by receipt and keep byte IDs after restart',async t=>{
  const legacy={id:'7f0b9876-1234-4321-a123-000000000017'};
  const prior=createHash('sha256').update(legacy.id+':256').digest('hex').slice(0,32);
  assert.equal(chatMessageId(legacy,256),prior);
  const ids=new Set();
  for (let n=0;n<4;n++) {
    const f=await setup(t);
    const prefix=header+' '.repeat(192);
    const first='<d p="1,1,25,1">甲🥇</d>',second='<d p="1,1,25,1">乙</d>';
    await f.add(prefix+first);
    const key=f.rows()[0].id;
    f.close(); f.open();
    await f.add(second+'</i>');
    const input=f.store.all('SELECT rowid,* FROM danmaku ORDER BY rowid DESC');
    const rows=layoutComments(input);
    assert.deepEqual(rows.map(m=>m.text),['甲🥇','乙']);
    assert.deepEqual(rows.map(m=>m.id),[key,chatMessageId(f.source,Buffer.byteLength(prefix+first))]);
    assert.equal(key,createHash('sha256').update(f.source.id+':'+Buffer.byteLength(prefix)).digest('hex').slice(0,32));
    assert.deepEqual(layoutComments(input,{rate:1}).map(row=>row.text),['甲🥇']);
    const old=input.map((row,i)=>({...row,source:legacy.id,id:String(i)}));
    assert.deepEqual(layoutComments(old).map(row=>row.text),['乙','甲🥇']);
    for (const row of rows) {
      assert.match(row.id,/^[a-f0-9]{32}$/);
      assert.ok(!ids.has(row.id));ids.add(row.id);
    }
  }
});

test('live comments reuse committed pending counts only until a clock change, expiry or restart',async t=>{
  const f=await setup(t);
  const monitor=()=>{
    let reads=0;
    const all=f.store.all.bind(f.store);
    f.store.all=(sql,...args)=>{
      if (sql.includes('SELECT data FROM bili_chat_wait')) reads++;
      return all(sql,...args);
    };
    return ()=>reads;
  };
  await f.add(header+base+message(2.1,'甲'));
  let reads=monitor();
  await f.add(message(2.2,'乙'));
  await f.add(message(2.3,'丙'));
  assert.equal(reads(),0);
  assert.equal(f.wait(),3);
  f.close();f.open();
  reads=monitor();
  await f.add(message(2.4,'丁'));
  assert.equal(reads(),1);
  await f.add(anchor(3));
  assert.equal(reads(),2);
  assert.equal(f.wait(),0);
  assert.deepEqual(f.rows().map(r=>r.text),['甲','乙','丙','丁']);
  await f.add(message(4,'第一条'));
  await f.add(message(5,'第二条'));
  assert.equal(f.wait(),2);
  await f.add(message(94,'到期'));
  assert.equal(f.wait(),2);
  assert.equal(f.rows().at(-1).text,'第一条');
  f.seal(120);
  await f.add('</i>');
  assert.equal(f.wait(),0);
  assert.equal(f.rows().length,7);
});

test('an aborted XML cursor write never publishes tentative pending capacity',async t=>{
  const f=await setup(t);
  await f.add(header+Array.from({length:4094},(_,i)=>message(1,String(i))).join(''));
  await f.add(message(2,'已提交'));
  assert.equal(f.wait(),4095);
  f.store.db.exec("CREATE TEMP TRIGGER stop_cursor BEFORE UPDATE OF xmlpos ON sources BEGIN SELECT RAISE(ABORT,'stop cursor'); END");
  await assert.rejects(f.add(message(3,'最后一个名额')),/stop cursor/);
  assert.equal(f.wait(),4095);
  f.store.db.exec('DROP TRIGGER stop_cursor');
  await f.add('');
  await f.add(message(4,'队列外'));
  assert.equal(f.wait(),4096);
  assert.deepEqual(f.rows().map(r=>r.text),['队列外']);
  f.seal(10);
  await f.add('</i>');
  assert.equal(f.wait(),0);
  assert.equal(f.rows().length,4097);
});

test('a sender write failure rolls back both the pending removal and the indexed message',async t=>{
  const f=await setup(t);
  await f.add(header+base+message(2.2,'等待'));
  const pos=()=>f.store.get('SELECT xmlpos FROM sources WHERE id=?',f.source.id).xmlpos;
  const before=pos();
  const {message:id}=f.store.get('SELECT message FROM bili_chat_wait');
  f.store.db.exec("CREATE TEMP TRIGGER fail_sender BEFORE INSERT ON danmaku_senders BEGIN SELECT RAISE(ABORT,'sender error'); END");
  await assert.rejects(f.add(anchor(3)),/sender error/);
  assert.equal(f.wait(),1);
  assert.equal(pos(),before);
  assert.deepEqual(f.rows(),[]);
  f.store.db.exec('DROP TRIGGER fail_sender');
  await f.add('');
  assert.equal(f.wait(),0);
  assert.deepEqual(f.rows().map(row=>row.id),[id]);
  assert.equal(f.store.get('SELECT uid FROM danmaku_senders WHERE message=?',id).uid,'14');
  assert.ok(pos()>before);
});

test('a mid-batch sender error cannot commit the other messages, flags or cursor',async t=>{
  const f=await setup(t);
  await f.add(header+base);
  const pos=()=>f.store.get('SELECT xmlpos FROM sources WHERE id=?',f.source.id).xmlpos;
  const before=pos();
  const xml=message(.1,'第一条').replace('cb="1"','cb="1" lottery="anchor:7"')+
    message(.15,'没有发送者').replace(',14,0"',',0,0"')+
    message(.2,'第二条').replace(',14,0"',',72,0"')+message(.3,'第三条');
  f.store.db.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON danmaku_senders
    WHEN NEW.uid='72' BEGIN SELECT RAISE(ABORT,'second sender'); END`);
  await assert.rejects(f.add(xml),/second sender/);
  assert.equal(pos(),before);
  assert.equal(f.rows().length,0);
  assert.deepEqual(f.store.all('SELECT * FROM danmaku_senders'),[]);
  assert.deepEqual(f.store.all('SELECT * FROM danmaku_filters'),[]);
  f.close();f.open();
  await f.add('');
  assert.equal(pos(),before+Buffer.byteLength(xml));
  assert.deepEqual(f.rows().map(r=>r.text),['第一条','没有发送者','第二条','第三条']);
  assert.deepEqual(f.store.all('SELECT uid FROM danmaku_senders ORDER BY rowid').map(r=>r.uid),['14','72','14']);
  assert.deepEqual(f.store.all('SELECT d.text FROM danmaku_senders s JOIN danmaku d ON d.id=s.message ORDER BY s.rowid')
    .map(r=>r.text),['第一条','第二条','第三条']);
  assert.equal(f.store.get('SELECT message FROM danmaku_filters').message,f.rows()[0].id);
  assert.equal(await fs.readFile(f.source.xml,'utf8'),header+base+xml);
});

test('a stale source cannot advance another session’s XML cursor',async t=>{
  const f=await setup(t),other=f.store.createSession({room:789});
  await fs.writeFile(f.source.xml,header+base+message(.5,'仅限原场次'));
  await f.ingest.readDanmaku({...f.source,session:other.id});
  assert.equal(f.rows().length,0);
  assert.equal(f.store.get('SELECT xmlpos FROM sources WHERE id=?',f.source.id).xmlpos,0);
  await f.add('');
  assert.deepEqual(f.rows().map(r=>r.session),[f.session.id]);
});

test('跨批处理一秒采样延迟和补发时，恢复后弹幕不被提前半秒',async t=>{
  const f=await setup(t);
  const stamps=[23.238284,24.238502,25.878550,26.241947,27.237216,28.239982];
  const samples=stamps.map((at,i)=>anchor(at,19.313+i,23.301+i));
  await f.add(header+samples.slice(0,3).join('')+message(25.958,'追上')+samples[3]);
  assert.equal(f.wait(),1);
  f.close();f.open();
  f.seal(26.006);
  await f.add(samples.slice(4).join('')+'</i>');
  assert.equal(f.wait(),0);
  assert.equal(f.rows().length,1);
  assert.ok(Math.abs(f.rows()[0].time-32.033)<.01,JSON.stringify(f.rows()[0].time));
});

test('a corroborated late batch survives XML indexing and a restart without hiding the next picture',async t=>{
  const f=await setup(t);
  const before = [0,1,2,3,4,5,5.64].map(x=>anchor(x)).join('');
  await f.add(header+before+anchor(6.74,5.96,5.96)+message(7,'缺口')+message(8,'缺口二'));
  assert.equal(f.wait(),2);
  f.close();f.open();
  f.seal(10);
  await f.add(message(9,'缺口三')+'<cbclock at="10" input="10" output="6" reliable="1" priorDelay="0.780"/>'+
    anchor(11,7,11)+message(11.4,'恢复')+anchor(12,8,12)+anchor(13,9,13)+'</i>');
  const rows=f.rows();
  assert.equal(f.wait(),0);
  assert.deepEqual(rows.map(x=>x.type),['cb-gap','cb-gap','cb-gap','d']);
  assert.deepEqual(layoutComments(rows).map(x=>x.text),['恢复']);
  assert.ok(Math.abs(rows[3].time-17.4)<.01);
});

test('partial UTF-8 XML, restart, mid-stream gap, late clock and split XML footer preserve IDs and senders',async t=>{
  const f=await setup(t);
  const first=header+base+message(1.3,'正常');
  await f.add(first+message(8,'缺口')+message(12.8,'恢复'));
  assert.equal(f.rows().length,1);assert.equal(f.wait(),2);
  f.close();f.open();
  await f.add(anchor(12,2.04)+anchor(13,3.04)+anchor(14,4.04)+message(16,'片尾')+'<d p="17');
  assert.equal(f.wait(),1);
  assert.equal(f.rows().find(row=>row.text==='恢复').time.toFixed(3),'12.840');
  f.seal(4.04);
  await f.add(',1,25,16777215,0,0,14,0" user="测试" cb="gap">换线</d>');
  await f.add('</i>');
  const rows=f.rows();
  assert.equal(rows.length,5);assert.equal(f.wait(),0);
  assert.deepEqual(rows.filter(row=>row.type==='cb-gap').map(row=>row.text),['缺口','换线','片尾']);
  assert.equal(rows[1].id,chatMessageId(f.source,Buffer.byteLength(first)));
  assert.equal(f.store.get('SELECT COUNT(*) n FROM danmaku_senders').n,5);
  assert.deepEqual(layoutComments(rows).map(m=>m.text),['正常','恢复']);
  f.close();f.open();await f.add('');
  assert.deepEqual(f.rows(),rows);
});

test('only a complete XML footer settles the short last clock window, independent of polling and restarts',async t=>{
  const prefix=header+anchor(2.115880,5.781,5.781)+anchor(3.107442,6.781,6.781);
  const body=prefix+message(3.108,'最后一段')+anchor(3.306154,6.981,6.981);
  for(const mode of ['one read','restart','interrupted']){
    const f=await setup(t);
    if(mode!=='one read'){
      await f.add(body);
      assert.equal(f.wait(),1);assert.equal(f.rows().length,0);
      f.close();f.open();
    }
    f.seal(7.018);
    if(mode==='interrupted'){
      await f.add('');f.now+=96000;await f.add('');
    }else await f.add((mode==='one read'?body:'')+'</i>');
    assert.equal(f.wait(),0);
    const [row]=f.rows();
    assert.equal(row.type,'d');
    assert.equal(row.id,chatMessageId(f.source,Buffer.byteLength(prefix)));
    assert.ok(Math.abs(row.time-10-(mode==='interrupted'?3.108:6.781562))<0.00001);
    assert.equal(f.store.get('SELECT COUNT(*) n FROM bili_chat_cleanup').n,0);
    assert.equal(await fs.readFile(f.source.xml,'utf8'),body+(mode==='interrupted'?'':'</i>'));
  }
});

test('reordered AVC pairs give the same layout in one read, incremental indexing and restart',async t=>{
  const rows=[header];
  for(let i=1;i<=10;i++){
    const at=i/2;
    rows.push(anchor(at-.01,at+2.73,at+502.73),anchor(at+.01,at+3.27,at+503.27));
    if(i>=2&&i<10)rows.push(message(at+.18,'标记'+i));
  }
  rows.push(message(6,'片尾无画面'));
  for(const step of [0,1,7]){
    const f=await setup(t);
    if(step)for(let i=0;i<rows.length;i+=step){
      await f.add(rows.slice(i,i+step).join(''));
      if(i===7){f.close();f.open();}
    }
    f.seal(8.35);
    await f.add((step?'':rows.join(''))+'</i>');
    assert.equal(f.wait(),0);
    const items=f.rows();
    assert.equal(items.length,9);
    assert.deepEqual(items.filter(m=>m.type==='cb-gap').map(m=>m.text),['片尾无画面']);
    for(let i=2;i<10;i++){
      const v=items.find(m=>m.text==='标记'+i);
      assert.ok(Math.abs(v.time-(13+i/2+.18))<.000001);
    }
    assert.equal(await fs.readFile(f.source.xml,'utf8'),rows.join('')+'</i>');
  }
});

test('a chat receipt during a video-only pause survives a split pair, catch-up and database restart',async t=>{
  const point=(time,output)=>anchor(time,output,600+output);
  const pair=(center,arrival)=>point(arrival??center-.012,center+7-.267)+
    point(arrival===undefined?center+.012:arrival+.001,center+7+.267);
  const before=header+Array.from({length:6},(_,i)=>pair((i+1)/2)).join('')+
    point(3.5,10.2)+message(4.4,'暂停中');
  const burst=point(6.5,10.26)+Array.from({length:7},(_,i)=>pair(3.5+i/2,6.502+i*.002)).join('');
  const after=Array.from({length:7},(_,i)=>pair(7+i/2)).join('');
  const tail=message(15.45,'片尾无画面')+'</i>';
  const xml=before+burst+after+tail;
  let expected;
  for (const incremental of [false,true]) {
    const f=await setup(t);
    if(incremental) {
      await f.add(before);
      assert.equal(f.wait(),1);
      await f.add(burst);
      assert.equal(f.wait(),1);
      assert.equal(f.rows().length,0);
      f.close();f.open();
      await f.add(after);
      assert.equal(f.wait(),0);
      assert.equal(f.rows().length,1);
    }
    f.seal(17.6);
    await f.add(incremental?tail:xml);
    const rows=f.rows().map(({text,time,type})=>({text,time,type}));
    assert.equal(rows.length,2);
    assert.equal(rows[0].type,'d');
    assert.ok(Math.abs(rows[0].time-f.source.start-11.4)<.3);
    assert.equal(rows[1].type,'cb-gap');
    if (expected) assert.deepEqual(rows,expected);
    else expected=rows;
    assert.equal(await fs.readFile(f.source.xml,'utf8'),xml);
  }
});

test('a short delayed batch uses a validated platform clock, never an invalid or unrelated timestamp',async t=>{
  const f=await setup(t);
  f.seal(14);
  const epoch=1797516200000;
  const points=Array.from({length:15},(_,i)=>anchor(i)).join('');
  const samples=[message(1,'a',epoch+1000),message(2,'b',epoch+2000),message(3,'c',epoch+3000)];
  await f.add(header+points+samples.join('')+message(9,'late',epoch+4500)+message(9.1,'unknown',5)+
    message(9.2,'invalid',epoch-90000)+message(9.3,'future',epoch+66000)+'</i>');
  assert.deepEqual(f.rows().map(row=>row.time),[11,12,13,14.5,19.1,19.2,19.3]);
});

test('a crash leaves no closing tag; release pending rows conservatively without granting deletion rights',async t=>{
  for(const suffix of ['', '<d cb="1" p="broken']) {
    const f=await setup(t);
    await f.add(header+base+message(2.2,'片内')+message(6,'片外')+suffix);
    f.seal(3);f.close();f.open();await f.add('');
    assert.equal(f.wait(),2); f.now+=20000;await f.add('');assert.equal(f.wait(),2);
    f.now+=110000;await f.add('');
    assert.equal(f.wait(),0);
    assert.deepEqual(f.rows().map(row=>row.type),['d','cb-gap']);
    assert.equal(f.store.get("SELECT COUNT(*) n FROM source_file_receipts WHERE fingerprint<>''").n,0);
    assert.equal(f.ingest.xmlStates.get(f.source.id).complete,false);
  }
});

test('source deletion cascades pending calibration, and rate changes re-use preserved XML messages', async t=>{
  const f=await setup(t);
  f.store.setting('danmaku-per-second',2);
  await f.add(header+base+[1.1,1.2,1.3,1.4,1.5].map((at,i)=>message(at,'msg'+i)).join('')+message(9,'waiting'));
  assert.equal(f.rows().length,5);assert.equal(f.store.messages(f.session.id).length,2);
  f.store.setting('danmaku-per-second',5);
  assert.equal(f.store.messages(f.session.id).length,5);
  assert.equal(f.wait(),1);
  f.store.run('DELETE FROM sources WHERE id=?',f.source.id);
  assert.equal(f.wait(),0);assert.equal(f.store.get('SELECT COUNT(*) n FROM bili_chat_clock').n,0);
});

test('legacy XML keeps the original clock and rate limit without allocating a new timing window',async t=>{
  const f=await setup(t);
  f.seal(10);f.store.setting('danmaku-per-second',1);
  await f.add('<i><d p="1.2">A</d><d p="1.3">B</d></i>');
  assert.deepEqual(f.rows().map(r=>[r.time,r.text]),[[11.2,'A']]);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM bili_chat_clock').n,0);
});

test('platform jitter stays on the media clock, real backlog uses a fresh stable median in this file',async t=>{
  const f=await setup(t), epoch=1797516200000;
  f.seal(17);
  const clocks=Array.from({length:18},(_,i)=>anchor(i)).join('');
  const timed=(at,delay)=>message(at,String(at),epoch+Math.round(1000*(at-delay)));
  await f.add(header+clocks+timed(1,0.1)+timed(2,0.3)+timed(3,0.2)+timed(4,1.3)+
    timed(5,0.4)+timed(6,0.5)+timed(7,0.6)+timed(11,3.5)+timed(12,0.5)+'</i>');
  assert.deepEqual(f.rows().map(row=>+row.time.toFixed(3)),[11,12,13,14,15,16,17,18,22]);
});

const burst=anchor(-0.1,0.04,0.04)+[1,2,3].map(i=>anchor(0.02*i,i+0.04,i+0.04,0)).join('');
const steadies=(count=5)=>Array.from({length:count},(_,j)=>anchor(j+1,j+4.04,j+4.04)).join('');
function newSegment(f, {duration=10,wall=12,session=f.session.id,key=true,chunks=true,start=22}={}) {
  const when=new Date(Date.parse(f.source.wall)+wall*1000).toISOString();
  const next=f.store.addSource(session,path.join(f.root,'next.flv'),start,when);
  f.store.run('UPDATE sources SET duration=? WHERE id=?',duration,next.id);
  if (key) f.store.run('INSERT INTO keyframes VALUES(?,?,0,0)',next.id,start+0.04);
  if (chunks) f.store.run('INSERT INTO chunks VALUES(?,0,?,?,?,1234)',next.id,start,start+duration,next.path);
  return async (text,closed=false)=>{
    if (closed) f.store.run('UPDATE sources SET closed=2 WHERE id=?',next.id);
    if (text) await fs.appendFile(next.xml,text);
    await f.ingest.readDanmaku(f.store.get('SELECT * FROM sources WHERE id=?',next.id));
    return next;
  };
}

function clockPairs(origin,count=4) {
  return Array.from({length:count},(_,i)=>{
    const at=(i+1)/2,left=3+at-.267,right=3+at+.267;
    return anchor(at-.012,left,origin+left)+anchor(at+.012,right,origin+right);
  }).join('');
}

const terminalPairs=header+clockPairs(100)+anchor(2.015,5.1,105.1);
test('an early receipt in a cached file survives a restart with its XML identity and no cleanup permission',async t=>{
  const frame=(at,out,ok=1)=>anchor(at,out,100+out,ok);
  const prefix=header+frame(-.08,.13)+frame(-.07,.66)+frame(-.05,.63)+frame(-.04,1.2)+
    Array.from({length:7},(_,i)=>frame((i+1)*.008,2.2+i,0)).join('');
  const lines=message(.413,'开头甲')+message(.683,'开头乙');
  const cadence=Array.from({length:9},(_,i)=>{
    const at=1+i*.75;
    return frame(at-.01,8+at-.27)+frame(at+.01,8+at+.27);
  });
  const xml=prefix+lines+cadence.join('')+'</i>';
  for (const split of [true,false]) {
    const f=await setup(t);
    if (split) {
      await f.add(prefix+lines+cadence[0]);
      assert.equal(f.wait(),2);
      assert.equal(f.rows().length,0);
      f.close();f.open();
      await f.add(cadence.slice(1).join(''));
      assert.equal(f.wait(),0);
    }
    f.seal(18);
    await f.add(split?'</i>':xml);
    const rows=f.rows();
    assert.deepEqual(rows.map(r=>[r.type,+r.time.toFixed(3)]),[['d',18.413],['d',18.683]]);
    assert.equal(rows[0].id,chatMessageId(f.source,Buffer.byteLength(prefix)));
    assert.equal(f.store.get('SELECT COUNT(*) n FROM bili_chat_cleanup').n,0);
    assert.equal(f.store.get('SELECT COUNT(*) n FROM bili_chat_bridge').n,0);
    const state=JSON.parse(f.store.get('SELECT window FROM bili_chat_clock').window);
    assert.equal(state.firstPicture,null);
    assert.equal(await fs.readFile(f.source.xml,'utf8'),xml);
  }
});

test('later ordinary comments do not overtake a paused receipt in the repeat filter',async t=>{
  const p=(at,out,ok=1)=>anchor(at,out,100+out,ok);
  const prefix=header+clockPairs(100)+p(2.35,5.2);
  const part=prefix+message(3,'同一条')+message(4.1,'同一条')+p(5.36,5.15)+p(5.39,5.75)+
    p(5.45,6.75,0)+p(5.52,7.75,0)+p(5.65,8.7,0)+p(6,9)+message(6.25,'同一条')+
    message(6.3,'同一条')+message(6.4,'同一条')+p(7,10);
  const end=p(8,11)+p(9,12)+'</i>';
  for(const split of [true,false]) {
    const f=await setup(t);
    if(split) {
      await f.add(part);
      assert.equal(f.wait(),5);
      assert.equal(f.rows().length,0);
      f.close();f.open();
    }
    f.seal(13);
    await f.add((split?'':part)+end);
    const rows=f.rows(),visible=f.store.messages(f.session.id);
    assert.equal(f.wait(),0);
    assert.equal(rows.length,5);
    assert.deepEqual(rows.map(r=>r.time),rows.map(r=>r.time).toSorted((a,b)=>a-b));
    assert.deepEqual(visible.map(r=>r.id),[chatMessageId(f.source,Buffer.byteLength(prefix))]);
    assert.equal(await fs.readFile(f.source.xml,'utf8'),part+end);
  }
});

const bufferedPairs=(origin=106)=>header+anchor(-1.5,.04,origin+.04,0)+
  anchor(-1.2,1.04,origin+1.04,0)+anchor(-.4,2.04,origin+2.04,0)+clockPairs(origin);

// The first file starts with a five-second buffer. It stops writing at
// 5.48 s, even though playback lasts 10.2 s. The next file opens at 14 s
// with eight seconds of pictures already cached. The two clocks differ
// by eleven seconds of original PTS, in agreement with 14 + 5 - 8.
function mixedTail(fault) {
  const point=(at,out,ok=1)=>anchor(at,out,100+out,ok);
  return header+(fault==='short'?'':point(1,6))+
    [2,3,4].map(t=>t===3 && fault==='few-pairs'?point(t,t+5):
      point(t-.01,t+5-.267)+point(t+.01,t+5+.267)).join('')+
    point(5.1,10.2)+point(fault==='late'?5.8:5.48,10.17,fault==='untrusted'?0:1);
}

function longOpening(origin) {
  return header+Array.from({length:8},(_,i)=>anchor(-4+i*.45,i+.04,origin+i+.04,0)).join('')+
    [.5,1,1.5,2].map(t=>anchor(t-.01,8+t-.267,origin+8+t-.267)+
      anchor(t+.01,8+t+.267,origin+8+t+.267)).join('');
}

test('one-Hz terminal samples bridge only to independently established buffered pictures',async t=>{
  for (const fault of ['valid','short','reset','unreliable','skew','late','missing','key','chunk','edited','order','origin']) {
    const f=await setup(t);
    const points=[1,2,3,4,5,5.5].filter(n=>n!==1||fault!=='short').map(n=>{
      const output=n+5+(fault==='skew' && n===3 ? .38 : 0);
      return anchor(n+(fault==='late' && n===5.5 ? .4 : 0),output,
        output+100+(fault==='reset' && n===3?1:0),fault==='unreliable' && n===2?0:1);
    });
    const first=message(7.25,'旧段停顿'),next=message(13.25,'换线',0,'gap');
    const original=header+points.join('')+first+next+'</i>';
    f.seal(10.5);await f.add(original);
    const before=f.rows();
    assert.deepEqual(before.map(r=>r.type),['cb-gap','cb-gap'],fault);
    if (fault==='edited'||fault==='order') {
      const field=fault==='edited'?'xmlChanged':'outOfOrder';
      f.store.run('UPDATE bili_chat_clock SET window=json_set(window,?,1)','$.'+field);
    }
    const feed=newSegment(f,{start:24,wall:14,duration:fault==='missing'?2:15,key:fault!=='key',chunks:fault!=='chunk'});
    const opening=longOpening(fault==='origin'?112:111);
    const target=await feed(opening);
    assert.deepEqual(f.rows(),before);
    f.close();f.open();await feed('</i>',true);await f.add('');
    const rows=f.rows();
    if (fault==='valid') {
      assert.deepEqual(rows.map(r=>[r.type,+r.time.toFixed(3)]),[['d',25.25],['d',31.25]]);
      assert.deepEqual(rows.map(r=>r.id),before.map(r=>r.id));
      assert.equal(f.store.get('SELECT COUNT(*) n FROM bili_chat_bridge WHERE target=?',target.id).n,2);
    } else assert.deepEqual(rows,before,fault);
    assert.equal(await fs.readFile(f.source.xml,'utf8'),original);
    assert.equal(await fs.readFile(target.xml,'utf8'),opening+'</i>');
  }
});

test('a cached tail cannot stamp late receipts on stale footage before the next file proves their positions',async t=>{
  const f=await setup(t);
  const tail=mixedTail(),first=message(7,'一'),second=message(9,'二'),third=message(13.5,'三');
  const xml=tail+first+second+third,opening=longOpening(111);
  await f.add(xml);
  assert.equal(f.wait(),3);
  f.seal(10.2);
  await f.add('</i>');
  const rows=()=>f.rows().map(r=>[r.type,+r.time.toFixed(3)]);
  assert.deepEqual(rows(),[['cb-gap',17],['cb-gap',19],['cb-gap',23.5]]);
  assert.equal(f.wait(),0);
  assert.equal(f.store.get('SELECT count(*) n FROM bili_chat_cleanup').n,0);
  const feed=newSegment(f,{start:24,wall:14,duration:16});
  const next=await feed(opening);
  assert.equal(f.store.messages(f.session.id).length,0);
  f.close();f.open();
  await feed('</i>',true);
  await f.add('');
  assert.deepEqual(rows(),[['d',25.05],['d',27.05],['d',31.55]]);
  const ids=[tail,tail+first,tail+first+second].map(x=>chatMessageId(f.source,Buffer.byteLength(x)));
  assert.deepEqual(f.rows().map(r=>r.id),ids);
  assert.ok(f.rows().every(r=>r.source===f.source.id));
  assert.equal(f.store.get('SELECT count(*) n FROM bili_chat_bridge WHERE target=?',next.id).n,3);
  assert.equal(f.store.get('SELECT count(*) n FROM bili_chat_cleanup').n,0);
  assert.equal(await fs.readFile(f.source.xml,'utf8'),xml+'</i>');
  assert.equal(await fs.readFile(next.xml,'utf8'),opening+'</i>');
});

test('mixed terminal samples require five independent beats, a matching opening and intact media',async t=>{
  for (const fault of ['short','few-pairs','untrusted','late','reset','offset','key','chunk','order','edited']) {
    const f=await setup(t);
    f.seal(10.2);
    const xml=mixedTail(fault)+message(9,'保留')+message(13.5,'保留二')+'</i>';
    await f.add(xml);
    const before=f.rows();
    assert.equal(before.length,2);
    if (fault==='order') f.store.run("UPDATE bili_chat_clock SET window=json_set(window,'$.outOfOrder',1)");
    if (fault==='edited') f.store.run("UPDATE bili_chat_clock SET window=json_set(window,'$.xmlChanged',1)");
    const feed=newSegment(f,{start:24,wall:14,duration:16,key:fault!=='key',chunks:fault!=='chunk'});
    await feed(longOpening(fault==='reset'?0:fault==='offset'?112:111)+'</i>',true);
    assert.deepEqual(f.rows(),before,fault);
    assert.equal(f.store.get('SELECT count(*) n FROM bili_chat_bridge').n,0,fault);
    assert.equal(f.store.get('SELECT count(*) n FROM bili_chat_cleanup').n,0,fault);
    assert.equal(await fs.readFile(f.source.xml,'utf8'),xml);
  }
});

test('a pre-handoff tail can follow a continuous original clock after both files seal, including across adjacent chunks',async t=>{
  const f=await setup(t);
  f.seal(5.35);
  const id=chatMessageId(f.source,Buffer.byteLength(terminalPairs));
  const xml=terminalPairs+message(4,'停顿中')+message(4.6,'换线中',0,'gap')+
    message(2.9,'画面以前')+message(6.1,'下一段已打开',0,'gap')+'</i>';
  await f.add(xml);
  assert.equal(f.rows()[0].type,'cb-gap');
  const feed=newSegment(f,{start:16,wall:6,chunks:false});
  const next=await feed(bufferedPairs());
  f.store.run('INSERT INTO chunks VALUES(?,0,16,16.98,?,1234)',next.id,next.path);
  f.store.run('INSERT INTO chunks VALUES(?,1,17,26,?,1234)',next.id,next.path);
  assert.equal(f.store.messages(f.session.id).length,0);
  f.close();f.open();
  await feed('</i>',true);
  const rows=f.rows();
  assert.deepEqual(rows.filter(r=>r.type==='d').map(r=>[r.text,+r.time.toFixed(3)]),[['停顿中',17],['换线中',17.6]]);
  assert.equal(rows[0].id,id);
  assert.equal(rows[0].source,f.source.id);
  assert.equal(f.store.get('SELECT target FROM bili_chat_bridge WHERE message=?',id).target,next.id);
  assert.equal(await fs.readFile(f.source.xml,'utf8'),xml);
  assert.equal(await fs.readFile(next.xml,'utf8'),bufferedPairs()+'</i>');
});

test('an extra final frame corroborates but cannot replace four complete pairs across a handoff',async t=>{
  for (const reason of ['single','prefetch','both','three','late','drift','rewritten','end-untrusted',
    'outside-pair','outside-time','trusted-reversal','prefetch-rewrite','reset','missing-key','missing-chunk']) {
    await t.test(reason,async t=>{
      const f=await setup(t);
      const at=reason==='late'?3.5:2.55,out=at+3+(reason==='drift' ? .42 : 0);
      const tail=reason==='prefetch'?terminalPairs:
        header+clockPairs(100,reason==='three'?3:4)+anchor(at,out,(reason==='rewritten'?102:100)+out,reason==='end-untrusted'?0:1);
      f.seal(out+.05);
      const prior=tail+message(5.75,'上个片段收到')+'</i>';
      await f.add(prior);
      assert.equal(f.rows()[0].type,'cb-gap');
      const feed=newSegment(f,{start:16,wall:6,key:reason!=='missing-key',chunks:reason!=='missing-chunk'});
      const origin=reason==='reset'?0:106;
      const before=(at,output)=>anchor(at,output,origin+output,0);
      const back=reason==='outside-pair' ? .93 : 1.30;
      const prefetch=header+before(-1.5,.04)+before(-1.20,1.04)+before(-1.17,1.61)+
        anchor(reason==='outside-time'?-.82:-1.06,back,origin+back+(reason==='prefetch-rewrite'?1:0),
          reason==='trusted-reversal'?1:0)+before(-.4,2.04)+clockPairs(origin);
      const opening=reason==='single'?bufferedPairs():prefetch;
      const next=await feed(opening);
      assert.equal(f.rows()[0].type,'cb-gap');
      f.close();f.open();
      await feed('</i>',true);
      const ok=['single','prefetch','both'].includes(reason);
      const [row]=f.rows();
      assert.equal(row.type,ok?'d':'cb-gap');
      assert.equal(row.id,chatMessageId(f.source,Buffer.byteLength(tail)));
      assert.equal(row.source,f.source.id);
      assert.equal(row.time,ok?18.75:15.75);
      assert.equal(f.store.get('SELECT count(*) n FROM bili_chat_bridge WHERE target=?',next.id).n,Number(ok));
      assert.equal(await fs.readFile(f.source.xml,'utf8'),prior);
      assert.equal(await fs.readFile(next.xml,'utf8'),opening+'</i>');
    });
  }
});

test('long late receipts require both sealed clocks, survive restart and never acquire cleanup rights',async t=>{
  const tail=header+anchor(-2,0,100)+anchor(-1,1,101)+clockPairs(100)+anchor(2.55,5.55,105.55);
  const first=message(9.5,'等待两侧');
  const xml=tail+first+message(10.9,'第二条')+message(11.1,'已越过开档')+'</i>';
  for (const reason of ['both','reset','edited','no-chunks','order','three-pairs']) {
    const f=await setup(t);
    f.seal(5.6);
    const input=reason==='three-pairs'?xml.replace(clockPairs(100,1),''):xml;
    await f.add(input);
    const rows=()=>f.rows().map(r=>[r.type,+r.time.toFixed(3)]);
    const before=rows();
    assert.deepEqual(before,[['cb-gap',19.5],['cb-gap',20.9],['cb-gap',21.1]]);
    const candidates=()=>f.store.get('SELECT count(*) n FROM bili_chat_cleanup').n;
    assert.equal(candidates(),0,reason);
    if (reason==='edited') f.store.run("UPDATE bili_chat_clock SET window=json_set(window,'$.xmlChanged',1)");
    if (reason==='order') f.store.run("UPDATE bili_chat_clock SET window=json_set(window,'$.outOfOrder',1)");
    const feed=newSegment(f,{start:21,wall:11,chunks:reason!=='no-chunks'});
    const next=await feed(bufferedPairs(reason==='reset'?0:111));
    assert.deepEqual(rows(),before);
    f.close();f.open();
    await feed('</i>',true);
    await f.add('');
    const ok=reason==='both';
    assert.deepEqual(rows(),ok?[['d',22.5],['d',23.9],['cb-gap',21.1]]:before,reason);
    const clock=JSON.parse(f.store.get('SELECT window FROM bili_chat_clock WHERE source=?',f.source.id).window);
    assert.deepEqual(clock.deferredTail.map(([id])=>id),f.rows().slice(ok?2:0).map(r=>r.id),reason);
    assert.equal(candidates(),0,reason);
    assert.equal(f.store.get('SELECT count(*) n FROM bili_chat_bridge WHERE target=?',next.id).n,ok?2:0);
    assert.deepEqual(f.rows().slice(0,2).map(r=>r.id),[input.split(first)[0],input.split(first)[0]+first]
      .map(p=>chatMessageId(f.source,Buffer.byteLength(p))));
    assert.equal(await fs.readFile(f.source.xml,'utf8'),input);
  }
});

test('the old footer may arrive after the new opening rolled away, without recovering the tail twice',async t=>{
  const f=await setup(t);
  await f.add(terminalPairs+message(4,'迟到封口'));
  const feed=newSegment(f,{start:16,wall:6,duration:156});
  const next=await feed(bufferedPairs());
  await feed(Array.from({length:150},(_,i)=>anchor(i+3,i+6,112+i)).join('')+'</i>',true);
  const clock=JSON.parse(f.store.get('SELECT window FROM bili_chat_clock WHERE source=?',next.id).window);
  assert.ok(clock.anchors[0].at>6 && clock.inputClock);
  assert.equal(f.wait(),1);
  f.close();f.open();
  f.seal(5.35);
  await f.add('</i>');
  await f.add('');
  assert.equal(f.rows().length,1);
  assert.equal(f.rows()[0].time,17);
  const counts=f.store.get('SELECT adjusted,gaps,indexed FROM bili_chat_clock WHERE source=?',f.source.id);
  assert.deepEqual([counts.adjusted,counts.gaps,counts.indexed],[1,0,1]);
});

test('a failed transfer rolls back the visible row and cursor and can retry after a restart',async t=>{
  const f=await setup(t);f.seal(5.35);
  await f.add(terminalPairs+message(4,'重启')+'</i>');
  const feed=newSegment(f,{start:16,wall:6});
  const next=await feed(bufferedPairs());
  const pos=()=>f.store.get('SELECT xmlpos FROM sources WHERE id=?',next.id).xmlpos;
  const before=pos();
  f.store.db.exec("CREATE TEMP TRIGGER fail_bridge BEFORE INSERT ON bili_chat_bridge BEGIN SELECT RAISE(ABORT,'transfer failed'); END");
  await assert.rejects(feed('</i>',true),/transfer failed/);
  assert.equal(pos(),before);
  assert.equal(f.rows()[0].type,'cb-gap');
  f.close();f.open();
  await feed('',true);
  assert.equal(f.rows()[0].type,'d');
  assert.equal(f.rows()[0].time,17);
  assert.equal(f.store.get('SELECT count(*) n FROM bili_chat_bridge').n,1);
});

test('a reset, changed input, unsafe clock, missing keyframe or partial coverage cannot move an ordinary tail',async t=>{
  for(const reason of ['reset','offset','prefix','weak','reordered','missing-key','chunk-gap','seq-gap',
    'changed','no-proof','shifted','old-order']){
    const f=await setup(t);f.seal(5.35);
    await f.add(terminalPairs+message(4,'停顿中')+'</i>');
    assert.equal(f.rows()[0].type,'cb-gap');
    if(reason==='changed')f.store.run("UPDATE bili_chat_clock SET window=json_set(window,'$.xmlChanged',1)");
    if(reason==='no-proof')f.store.run('DELETE FROM bili_chat_cleanup');
    if(reason==='shifted')f.store.run('UPDATE bili_chat_cleanup SET corrected=3.15');
    if(reason==='old-order')f.store.run("UPDATE bili_chat_clock SET window=json_set(window,'$.outOfOrder',1)");
    const feed=newSegment(f,{start:16,wall:6,key:reason!=='missing-key',chunks:false});
    let xml=bufferedPairs(reason==='reset'?0:reason==='offset'?107:106);
    if(reason==='prefix')xml=xml.replace('input="107.04"','input="110.04"');
    if(reason==='weak')xml=xml.replace('reliable="1"','reliable="0"');
    if(reason==='reordered')xml+=anchor(.1,4,110);
    const next=await feed(xml);
    f.store.run('INSERT INTO chunks VALUES(?,0,16,16.98,?,1234)',next.id,next.path);
    f.store.run('INSERT INTO chunks VALUES(?,?,?,26,?,1234)',next.id,reason==='seq-gap'?2:1,
      reason==='chunk-gap'?17.2:17,next.path);
    await feed('</i>',true);
    assert.equal(f.rows()[0].type,'cb-gap',reason);
    assert.equal(f.store.get('SELECT count(*) n FROM bili_chat_bridge').n,0,reason);
  }
});

test('only marked messages covered by recovered pictures cross a reset, without changing XML identity or flags',async t=>{
  const f=await setup(t); f.seal(3);
  const before=header+base+message(8.8,'早于首帧',0,'gap')+message(9.4,'已断流');
  const xml=before+message(9.5,'回补一',0,'gap')+
    message(11.7,'回补二',0,'gap').replace('<d ','<d lottery="anchor:123" ')+message(12.05,'晚于开段',0,'gap')+'</i>';
  await f.add(xml);
  const id=chatMessageId(f.source,Buffer.byteLength(before));
  assert.deepEqual(f.store.messages(f.session.id),[]);
  const feed=newSegment(f);
  await feed(header+burst+message(0.2,'开头')+steadies(3));
  assert.equal(f.wait(),1);
  assert.ok(f.rows().every(r=>r.type==='cb-gap'));
  f.close();f.open();
  const next=await feed(anchor(4,7.04,7.04)+anchor(5,8.04,8.04));
  assert.equal(f.wait(),0);
  const rows=f.rows();
  assert.deepEqual(rows.filter(r=>r.type==='cb-gap').map(r=>r.text),['早于首帧','已断流','晚于开段']);
  assert.deepEqual(rows.filter(r=>r.type==='d').map(r=>[r.text,+r.time.toFixed(3)]),
    [['回补一',22.54],['回补二',24.74],['开头',25.24]]);
  assert.equal(rows[2].id,id);assert.equal(rows[2].source,f.source.id);
  assert.equal(f.store.get('SELECT target FROM bili_chat_bridge WHERE message=?',id).target,next.id);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM danmaku_senders').n,6);
  assert.deepEqual(f.store.messages(f.session.id).map(r=>r.text),['回补一','开头']);
  assert.equal(f.store.get('SELECT gaps FROM bili_chat_clock WHERE source=?',f.source.id).gaps,3);
  await feed('</i>',true); f.close();f.open(); await f.add('');await feed('');
  assert.deepEqual(f.rows(),rows);
  assert.equal(await fs.readFile(f.source.xml,'utf8'),xml);
});

test('a prewarmed opening can recover only the bracketed part of the handoff, even after restart',async t=>{
  const prefix=anchor(-1.75,.125,.125)+anchor(-1.70,1.25,1.25,0);
  const opening=header+prefix+message(.1,'三')+anchor(.3,2.25,2.25);
  const stable=anchor(1,2.95,2.95)+anchor(1.7,3.65,3.65);
  for (const split of [true,false]) {
    const f=await setup(t);f.seal(3);
    const original=header+base+message(9.2,'未经确认',0,'gap')+message(10.5,'一',0,'gap')+
      message(11.8,'二',0,'gap')+'</i>';
    await f.add(original);
    const feed=newSegment(f);
    if (split) {
      await feed(opening);
      assert.ok(f.rows().every(r=>r.type==='cb-gap'));
      assert.equal(f.wait(),1);
      f.close();f.open();
    }
    const next=await feed((split?'':opening)+stable+'</i>',true);
    assert.deepEqual(f.rows().map(r=>[r.text,r.type,+r.time.toFixed(3)]),[
      ['未经确认','cb-gap',19.2],['一','d',23.35],['二','d',24],['三','d',24.15]]);
    const clock=JSON.parse(f.store.get('SELECT window FROM bili_chat_clock WHERE source=?',next.id).window);
    assert.equal(clock.firstPicture,null);
    assert.equal(await fs.readFile(f.source.xml,'utf8'),original);
  }
});

test('a single prefetched packet cannot cross a reset, missing keyframe, stall or unstable opening',async t=>{
  for(const fault of ['reset','unknown','key','chunk','late','short','untrusted','drift']) {
    const f=await setup(t);f.seal(3);
    await f.add(header+base+message(11.8,'保留',0,'gap')+'</i>');
    const feed=newSegment(f,{key:fault!=='key',chunks:fault!=='chunk'});
    const prefix=anchor(-1.75,.125,.125,fault==='unknown'?0:1)+
      anchor(-1.70,1.25,fault==='reset'?16:1.25,0);
    const at=fault==='late'?2:.3;
    await feed(header+prefix+anchor(at,2.25,2.25,fault==='untrusted'?0:1)+anchor(at+.7,2.95,2.95)+
      (fault==='short'?'':anchor(at+1.4,fault==='drift'?4.15:3.65,fault==='drift'?4.15:3.65))+'</i>',true);
    assert.equal(f.rows()[0].type,'cb-gap',fault);
  }
});

test('a delayed XML footer can confirm a bridge after the next rolling window expired and the editor restarted',async t=>{
  const f=await setup(t); f.seal(3);
  await f.add(header+base+message(10,'等待文件尾',0,'gap'));
  const feed=newSegment(f,{duration:220});
  await feed(header+burst+steadies(210)+'</i>',true);
  assert.equal(f.rows()[0].type,'cb-gap');
  f.close();f.open(); await f.add('</i>');
  assert.equal(f.rows()[0].type,'d');
  assert.equal(f.rows()[0].time.toFixed(2),'23.04');
});

test('ambiguous files, interrupted XML and missing or unrelated video cannot authorize a bridge',async t=>{
  for (const cause of ['wall','duration','key','chunks','session','simultaneous','between','footer','no-burst','rewrite','stall','expired']) {
    const f=await setup(t); f.seal(3);
    const opts={};
    if (cause==='wall') opts.wall=13;
    if (cause==='duration') opts.duration=0.8;
    if (cause==='key') opts.key=false;
    if (cause==='chunks') opts.chunks=false;
    if (cause==='session') opts.session=f.store.createSession({room:456,created:f.source.wall}).id;
    if (cause==='expired') {opts.start=110;opts.wall=100;}
    if (cause==='between' || cause==='simultaneous')
      f.store.addSource(f.session.id,path.join(f.root,'other.flv'),cause==='between'?18:22,f.source.wall);
    await f.add(header+base+message(cause==='expired'?98:10,'缺画面',0,'gap')+(cause==='footer'?'':'</i>'));
    const feed=newSegment(f,opts);
    const clocks=cause==='no-burst'?base+anchor(3)+anchor(4)+anchor(5):
      cause==='rewrite'?burst.replace('input="2.04"','input="6.04"')+steadies():
      cause==='stall'?burst+anchor(3,4.04,4.04)+steadies():burst+steadies();
    await feed(header+clocks+'</i>',true);
    assert.equal(f.rows()[0].type,'cb-gap',cause);
  }
});

test('a delayed bridge event must fit after clock correction, and adjacent packet boundaries do not lose a frame',async t=>{
  const f=await setup(t), epoch=1797516200000;
  f.seal(4);
  await f.add(header+base+anchor(3)+[1,2,3].map(i=>message(i,'标记'+i,epoch+i*1000)).join('')+
    message(9.95,'跨包',epoch+9950,'gap')+message(10.95,'缺包',epoch+10950,'gap')+
    message(11.7,'旧包',epoch+4500,'gap')+'</i>');
  const feed=newSegment(f,{chunks:false});
  const next=await feed(header);
  for (const [seq,start,end] of [[0,22.04,22.98],[1,23,23.98],[3,24,32]])
    f.store.run('INSERT INTO chunks VALUES(?,?,?,?,?,1234)',next.id,seq,start,end,next.path);
  await feed(burst+steadies()+'</i>',true);
  const rows=f.rows();
  assert.equal(rows.find(r=>r.text==='跨包').time.toFixed(2),'22.99');
  assert.deepEqual(rows.filter(r=>r.type==='cb-gap').map(r=>r.text),['缺包','旧包']);
});

// A handoff can leave a receipt in the old XML while the replacement
// video is already playing. The next XML opens one short GOP later.
const shortOpening=(at=-1,step=1)=>Array.from({length:5},(_,i)=>
  anchor(at+i*step,i*step,34+i*step));

test('a short steady opening restores only bracketed handoff receipts after both files seal',async t=>{
  for (const [at,split] of [[-1.009,true],[-.991,false],[-1,false]]) {
    const f=await setup(t);
    f.seal(3);
    const prefix=header+base+message(10,'断流中',0,'gap')+message(11.1,'首帧边缘',0,'gap');
    const input=prefix+message(11.5,'换线首帧',0,'gap')+message(11.9,'末帧边缘',0,'gap');
    await f.add(input+(split?'':'</i>'));
    const feed=newSegment(f),samples=shortOpening(at);
    if(split){
      await feed(header+samples.slice(0,3).join(''));
      f.close();f.open();
      await feed(samples.slice(3).join(''));
    }else await feed(header+samples.join(''));
    assert.ok(f.rows().every(row=>row.type==='cb-gap'));
    const next=await feed('</i>',true);
    if(split){
      assert.ok(f.rows().every(row=>row.type==='cb-gap'));
      await f.add('</i>');
    }
    const before=f.rows(),restored=before.filter(row=>row.type==='d');
    assert.deepEqual(restored.map(r=>r.text),['换线首帧']);
    const row=restored[0];
    assert.ok(Math.abs(row.time-(next.start-.5-at))<.001);
    assert.equal(row.id,chatMessageId(f.source,Buffer.byteLength(prefix)));
    assert.equal(row.source,f.source.id);
    assert.equal(f.store.get('SELECT target FROM bili_chat_bridge WHERE message=?',row.id).target,next.id);
    f.close();f.open();
    await f.add('');await feed('');
    assert.deepEqual(f.rows(),before);
    assert.equal(await fs.readFile(f.source.xml,'utf8'),input+'</i>');
  }
});

test('a short opening needs five steady clock samples, an intact XML and a usable video interval',async t=>{
  for (const cause of ['few','unreliable','reset','drift','burst','change','wall','key','chunk','footer','old']) {
    const f=await setup(t);f.seal(3);
    await f.add(header+base+(cause==='old'?anchor(2.2,2.2,2.2,0):'')+message(11.5,'待确认',0,'gap')+'</i>');
    const feed=newSegment(f,{wall:cause==='wall'?11:12,key:cause!=='key',chunks:cause!=='chunk'});
    const samples=shortOpening();
    if(cause==='few')samples.pop();
    if(cause==='unreliable')samples[4]=anchor(3,4,38,0);
    if(cause==='reset')samples[3]=anchor(2,3,0);
    if(cause==='drift')samples[4]=anchor(3.5,4,38);
    if(cause==='burst')samples[1]=anchor(-.97,1,35);
    const prefix=header+samples.slice(0,2).join('');
    const next=await feed(prefix);
    if(cause==='change'){
      await fs.rename(next.xml,next.xml+'.old');
      await fs.writeFile(next.xml,prefix);
    }
    await feed(samples.slice(2).join('')+(cause==='footer'?'':'</i>'),true);
    assert.equal(f.rows()[0].type,'cb-gap',cause);
    assert.equal(f.store.get('SELECT COUNT(*) n FROM bili_chat_bridge WHERE target IS NOT NULL').n,0,cause);
  }
});

// An opening GOP with reordered AVC timestamps that started arriving before
// the XML. The two points at -1.90 and -1.30 are both real saved pictures.
const earlyVideo=()=>[[-2.4,.12],[-2.38,.65],[-2.36,.62],[-2.32,1.2],
  [-1.9,1.71],[-1.3,2.31],[-.82,2.28],[-.81,2.82],[.03,3.4]]
  .map(([at,output])=>anchor(at,output,4000+output)).join('');

test('two measured frames before XML opening recover only marked handoff receipts between those frames',async t=>{
  for (const late of [false,true]) {
    const f=await setup(t);f.seal(3);
    const prefix=header+base+message(9.61,'早于可用区间',0,'gap')+message(10.5,'普通消息');
    const input=prefix+message(10.5,'可恢复',0,'gap')+message(11.5,'未被夹住',0,'gap');
    await f.add(input+(late?'':'</i>'));
    const feed=newSegment(f,{duration:160}),first=earlyVideo();
    await feed(header+first.slice(0,first.indexOf('at="-1.3"')));
    f.close();f.open();
    const next=await feed(first.slice(first.indexOf('at="-1.3"'))+
      Array.from({length:141},(_,i)=>anchor(i+1,i+4.4,4004.4+i)).join(''));
    assert.ok(f.rows().every(x=>x.type==='cb-gap'));
    f.close();f.open();
    await feed('</i>',true);
    if(late) {
      assert.ok(f.rows().every(x=>x.type==='cb-gap'));
      await f.add('</i>');
    }
    assert.deepEqual(f.rows().filter(x=>x.type==='d').map(x=>[x.text,+x.time.toFixed(2)]),[['可恢复',24.11]]);
    const row=f.rows().find(r=>r.text==='可恢复');
    assert.equal(row.source,f.source.id);
    assert.equal(row.id,chatMessageId(f.source,Buffer.byteLength(prefix)));
    assert.equal(f.store.get('SELECT target FROM bili_chat_bridge WHERE message=?',row.id).target,next.id);
    assert.equal(await fs.readFile(f.source.xml,'utf8'),input+'</i>');
    const before=f.rows();f.close();f.open();await f.add('');await feed('');
    assert.deepEqual(f.rows(),before);
    assert.deepEqual(f.store.all('PRAGMA foreign_key_check'),[]);
  }
});

test('early handoff proof rejects a rewritten clock, unreliable frame, missing chunk or keyframe, and changed XML',async t=>{
  for (const cause of ['origin','order','unreliable','short','wall','key','chunk','changed','last','delayed']) {
    const f=await setup(t);f.seal(3);
    const epoch=1797516200000;
    const calibration=[0,1,2].map(i=>message(i,'标记'+i,epoch+1000*i)).join('');
    await f.add(header+base+(cause==='last'?anchor(2.1,2.1,2.1,0):'')+calibration+
      message(10.5,'待确认',cause==='delayed'?epoch+6500:0,'gap')+'</i>');
    const feed=newSegment(f,{duration:cause==='short'?2:10,key:cause!=='key',chunks:cause!=='chunk',wall:cause==='wall'?9:12});
    let clocks=earlyVideo();
    if (cause==='origin') clocks=clocks.replace('input="4002.31"','input="7002.31"');
    if (cause==='order') clocks=clocks.replace('at="-2.36"','at="-2.39"');
    if (cause==='unreliable') clocks=clocks.replace(anchor(-1.3,2.31,4002.31),anchor(-1.3,2.31,4002.31,0));
    if (['order','origin','unreliable'].includes(cause)) assert.notEqual(clocks,earlyVideo());
    if (cause==='changed') {
      const next=await feed(header+clocks);
      await fs.rename(next.xml,next.xml+'.prior');
      await fs.writeFile(next.xml,header+clocks);
      await feed('</i>',true);
    } else await feed(header+clocks+'</i>',true);
    assert.equal(f.rows().find(r=>r.text==='待确认').type,'cb-gap',cause);
  }
});

test('a burst after steady playback cannot move the opening on either live or full-file indexing',async t=>{
  for (const incremental of [false,true]) {
    const f=await setup(t);f.seal(3);
    await f.add(header+base+message(11,'换线',0,'gap')+'</i>');
    const feed=newSegment(f);
    const first=header+anchor(0,0.04,0.04)+message(0.2,'开头')+anchor(1,1.04,1.04);
    const rest=[1,2,3].map(i=>anchor(1+0.02*i,i+1.04,i+1.04,0)).join('')+
      [2,3,4,5,6].map(i=>anchor(i,i+3.04,i+3.04)).join('')+'</i>';
    if (incremental) await feed(first);
    await feed(incremental?rest:first+rest,true);
    assert.equal(f.rows()[0].type,'cb-gap');
    assert.equal(f.rows()[1].time.toFixed(2),'22.24');
  }
});

test('arrival jitter at the first steady point cannot reverse comments across the handoff',async t=>{
  const f=await setup(t);f.seal(3);
  await f.add(header+base+message(11.99,'刚换线',0,'gap')+'</i>');
  const feed=newSegment(f);
  await feed(header+burst+steadies().replace('at="1"','at="1.25"')+
    [0,1.24,1.25,1.26].map(at=>message(at,String(at))).join('')+'</i>',true);
  const times=f.rows().map(r=>r.time);
  assert.equal(times[3].toFixed(2),'26.04');
  assert.ok(times.every((time,i)=>!i || time>times[i-1]));
});

const setStatus=(f,status)=>f.store.run('UPDATE sessions SET status=? WHERE id=?',status,f.session.id);
const cleanupRows=f=>f.store.get('SELECT COUNT(*) n FROM bili_chat_cleanup WHERE session=?',f.session.id).n;

test('only a finished broadcast removes proven holes and tails, with filters and senders but no XML changes',async t=>{
  const f=await setup(t);
  f.seal(4.04);
  const xml=header+base+message(1.5,'正常')+message(8,'中断').replace('<d ','<d lottery="anchor:321" ')+
    anchor(12,2.04)+anchor(13,3.04)+anchor(14,4.04)+message(13.3,'恢复')+message(16,'尾部')+'</i>';
  await f.add(xml);
  const original=f.rows(), good=original.filter(r=>r.type==='d');
  const cursor=()=>f.store.get('SELECT xmlpos FROM sources WHERE id=?',f.source.id).xmlpos;
  const pos=cursor(), stat=await fs.stat(f.source.xml,{bigint:true});
  assert.equal(good.length,2);assert.equal(cleanupRows(f),2);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM danmaku_filters').n,1);
  const listed=f.store.messages(f.session.id);
  for (const status of ['recording','waiting','recording','finishing']) {
    setStatus(f,status);await f.ingest.tick();assert.deepEqual(f.rows(),original);
  }
  setStatus(f,'finished');
  f.close();f.open();await f.ingest.tick();
  assert.deepEqual(f.rows(),good);assert.equal(cleanupRows(f),0);
  assert.deepEqual(f.store.messages(f.session.id),listed);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM danmaku_senders').n,2);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM danmaku_filters').n,0);
  assert.deepEqual(f.store.all('PRAGMA foreign_key_check'),[]);
  const stats=f.store.get('SELECT indexed,gaps FROM bili_chat_clock WHERE source=?',f.source.id);
  assert.deepEqual([stats.indexed,stats.gaps],[2,0]);
  f.close();f.open();await f.ingest.tick();await f.ingest.tick();
  assert.deepEqual(f.rows(),good);assert.equal(cursor(),pos);
  assert.equal(await fs.readFile(f.source.xml,'utf8'),xml);
  assert.equal((await fs.stat(f.source.xml,{bigint:true})).mtimeNs,stat.mtimeNs);
});

test('wait for all XML footers, then retry the bridge before clearing anything outside recovered footage',async t=>{
  const f=await setup(t);f.seal(3);
  await f.add(header+base+message(8,'早于首帧',0,'gap')+message(9.5,'回补',0,'gap')+'</i>');
  const feed=newSegment(f,{chunks:false});
  const next=await feed(header+burst+steadies(),true);
  setStatus(f,'finished');await f.ingest.tick();
  assert.equal(cleanupRows(f),2);assert.equal(f.rows().length,2);
  await feed('</i>',true);
  assert.ok(f.rows().every(r=>r.type==='cb-gap'));
  f.store.run('INSERT INTO chunks VALUES(?,0,22,32,?,1234)',next.id,next.path);
  await f.ingest.tick();
  const rows=f.rows();
  assert.deepEqual(rows.map(r=>[r.text,r.time.toFixed(2),r.type]),[['回补','22.54','d']]);
  assert.equal(f.store.get('SELECT target FROM bili_chat_bridge').target,next.id);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM bili_chat_bridge').n,1);
  assert.equal(cleanupRows(f),0);
  assert.deepEqual(f.store.all('PRAGMA foreign_key_check'),[]);
});

test('no cleanup on changed XML, incomplete session, uncertain clocks, pending work or another platform',async t=>{
  for (const cause of ['edited','absent','video-error','session-error','unsealed','unknown-opening','pending','platform','removed','active-export']) {
    const f=await setup(t);f.seal(3);
    await f.add(header+base+message(10,'保留',0,'gap')+(cause==='unsealed'?'':'</i>'));
    if (cause==='edited') await fs.appendFile(f.source.xml,' ');
    if (cause==='absent') await fs.rename(f.source.xml,f.source.xml+'.away');
    if (cause==='video-error') f.store.run("UPDATE sources SET error='truncated' WHERE id=?",f.source.id);
    if (cause==='session-error') f.store.run("UPDATE sessions SET error='stopped' WHERE id=?",f.session.id);
    if (cause==='unknown-opening') await newSegment(f)(header+burst+'</i>',true);
    if (cause==='pending') f.store.run("INSERT INTO bili_chat_wait VALUES(?,'later',10,'{}')",f.source.id);
    if (cause==='platform') f.store.run('UPDATE sessions SET room=0 WHERE id=?',f.session.id);
    if (cause==='removed') f.store.run("UPDATE sessions SET deleted_at='hidden' WHERE id=?",f.session.id);
    if (cause==='active-export') f.store.run("INSERT INTO jobs(id,session,status) VALUES('active',?,'running')",f.session.id);
    setStatus(f,'finished');await f.ingest.tick();
    assert.equal(f.rows().length,1,cause);assert.equal(f.rows()[0].type,'cb-gap',cause);
    if (cause==='active-export') {
      f.store.run("UPDATE jobs SET status='done' WHERE id='active'");
      await f.ingest.tick();assert.equal(f.rows().length,0);
    }
  }
});

test('a failed cleanup rolls back every delete and can resume without duplicating or sweeping legacy rows',async t=>{
  const f=await setup(t); f.seal(3);
  await f.add(header+base+message(5,'甲',0,'gap').replace('<d ','<d lottery="anchor:456" ')+
    message(6,'乙',0,'gap')+'</i>');
  f.store.run("INSERT INTO danmaku VALUES('old',?,?,20,'old','历史','cb-gap','1')",f.session.id,f.source.id);
  const rows=f.rows();
  f.store.db.exec(`CREATE TEMP TRIGGER fail_cleanup BEFORE DELETE ON danmaku
    WHEN OLD.text='乙' BEGIN SELECT RAISE(ABORT,'test failure'); END;`);
  setStatus(f,'finished');await f.ingest.tick();
  assert.deepEqual(f.rows(),rows);assert.equal(cleanupRows(f),2);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM danmaku_filters').n,1);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM bili_chat_bridge').n,2);
  f.close();f.open();await f.ingest.tick();
  assert.deepEqual(f.rows().map(r=>r.id),['old']);assert.equal(cleanupRows(f),0);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM danmaku_senders').n,0);
});

test('replacing an open XML with a same-length prefix before the footer cannot approve cleanup',async t=>{
  const f=await setup(t); f.seal(3);
  const prefix=header+base+message(5,'甲',0,'gap');
  await f.add(prefix);
  await fs.rename(f.source.xml,f.source.xml+'.original');
  f.close();f.open();
  await f.add(prefix.replace('甲','乙')+'</i>');
  setStatus(f,'finished');await f.ingest.tick();
  assert.equal(f.rows()[0].text,'甲');
  assert.equal(await fs.readFile(f.source.xml+'.original','utf8'),prefix);
  assert.equal(await fs.readFile(f.source.xml,'utf8'),prefix.replace('甲','乙')+'</i>');
});

test('a composition offset alone cannot turn an uncertain final frame into a verified hole',async t=>{
  const f=await setup(t);f.seal(2);
  const stamps=[0,1,2].map(at=>anchor(at,at+0.08,at+9.08)).join('');
  await f.add(header+stamps+message(1.96,'末帧')+message(7,'无画面',0,'gap')+'</i>');
  assert.equal(cleanupRows(f),1);
  setStatus(f,'finished');await f.ingest.tick();
  assert.deepEqual(f.rows().map(row=>[row.text,row.type]),[['末帧','cb-gap']]);
});

test('after a temporary failure the running editor retries and leaves a different session intact',async t=>{
  const f=await setup(t); f.seal(3);
  await f.add(header+base+message(6,'待清理',0,'gap')+'</i>');
  const other=f.store.createSession({room:456,created:f.source.wall});
  const feed=newSegment(f,{session:other.id});
  await feed(header+base+message(17,'另一个场次',0,'gap')+'</i>',true);
  f.store.db.exec("CREATE TEMP TRIGGER fail_once BEFORE DELETE ON danmaku BEGIN SELECT RAISE(ABORT,'busy'); END;");
  setStatus(f,'finished');await f.ingest.tick();
  f.store.db.exec('DROP TRIGGER fail_once');
  await f.ingest.tick();await f.ingest.tick();
  assert.equal(f.rows().length,2);
  f.now+=1100;await f.ingest.tick();await f.ingest.tick();
  assert.deepEqual(f.rows().map(row=>row.session),[other.id]);
});

test('the former XML read horizon remains available when late clocks cross both the room quantum and the wait budget',async t=>{
  const f=await setup(t);
  const burst=Array.from({length:4250},(_,i)=>message(6,'时钟稍后到达'+i)).join('');
  const xml=header+base+burst+anchor(12,2.04)+anchor(13,3.04)+anchor(14,4.04)+'</i>';
  f.seal(4.04);
  await fs.writeFile(f.source.xml,xml);
  const state=()=>f.ingest.xmlStates.get(f.source.id);
  const clock=()=>JSON.parse(f.store.get('SELECT window FROM bili_chat_clock WHERE source=?',f.source.id).window);
  const read=()=>f.ingest.readDanmaku(f.store.get('SELECT * FROM sources WHERE id=?',f.source.id),new Set());
  await read();
  assert.equal(state().complete,false);
  assert.equal(clock().anchors.at(-1).at,2);
  assert.ok(!clock().sealed);
  assert.ok(f.rows().length>0 && f.rows().length<4250);
  for(let i=0;i<12 && !state().complete;i++)await read();
  assert.ok(state().complete);
  assert.equal(state().lookahead,undefined);
  assert.equal(clock().anchors.at(-1).at,14);
  assert.equal(f.wait(),0);
  const rows=f.rows();
  assert.equal(rows.length,4250);
  assert.ok(rows.every(m=>m.type==='cb-gap' && m.time===16));
  assert.equal(f.store.get('SELECT count(*) AS n FROM bili_chat_cleanup WHERE corrected IS NULL').n,4250);
  assert.equal(await fs.readFile(f.source.xml,'utf8'),xml);
});

test('an early batch observes a verified duration cutoff without authorizing early cleanup',async t=>{
  const f=await setup(t);
  f.seal(1.7);
  await f.add(header+base+Array.from({length:620},(_,i)=>message(1.875,String(i))).join('')+'</i>');
  const rows=f.rows();
  assert.equal(rows.length,620);
  assert.ok(rows.every(m=>m.type==='cb-gap'));
  assert.equal(f.wait(),0);
  assert.equal(f.store.get('SELECT count(*) n FROM bili_chat_cleanup').n,0);
});

test('a growing XML and a stationary backlog commit the same complete UTF-8 records per room turn',async t=>{
  let expected;
  for (const grow of [false,true]) {
    const f=await setup(t),backlog=new Set();
    const rows=Array.from({length:3500},(_,i)=>i<1400
      ? `<d cb="1" p="${i/50},1,25,16777215,0,0,14,0">测试 ${i}</d>`
      : message(i/50,'弹幕🌟'+i));
    const initial=header+base+rows.join('')+anchor(72);
    await fs.writeFile(f.source.xml,initial);
    const calls=t.mock.method(f.ingest,'indexChatBatch').mock;
    const source=()=>f.store.get('SELECT * FROM sources WHERE id=?',f.source.id);
    async function turn(){backlog.clear();await f.ingest.readDanmaku(source(),backlog);}
    await turn();
    assert.ok(backlog.has(f.source.id));
    const window=f.ingest.xmlStates.get(f.source.id).lookahead;
    assert.ok(window.turn<65536 && window.turn>=49152);
    assert.equal(window.end,Buffer.byteLength(initial));
    const firstRange=window.ranges.get(source().xmlpos);
    assert.ok(firstRange.bytes<=window.turn);
    calls.resetCalls();
    const offset=source().xmlpos;
    const suffix=grow?message(72.5,'后来的一条'):'';
    if(grow)await fs.appendFile(f.source.xml,suffix);
    await turn();
    const batches=calls.calls.map(call=>call.arguments[6]);
    assert.equal(source().xmlpos-offset,firstRange.bytes);
    assert.ok(batches.length>1 && batches.every(batch=>batch.length<=512));
    assert.equal(batches[0][0].offset,offset);
    assert.equal(source().xmlpos,batches.at(-1).at(-1).end);
    const spans=batches.flat().map(record=>[record.offset,record.end]);
    if (grow) assert.deepEqual(spans,expected);
    else expected=spans;
    for(let i=0;i<16 && backlog.size;i++)await turn();
    assert.equal(source().xmlpos,Buffer.byteLength(initial+suffix));
    f.seal(75);
    await f.add(anchor(74)+'</i>');
    const indexed=f.rows();
    assert.equal(f.wait(),0);
    assert.equal(indexed.length,rows.length+Number(grow));
    assert.equal(new Set(indexed.map(row=>row.id)).size,indexed.length);
    assert.equal(indexed.at(-1).text,grow?'后来的一条':'弹幕🌟3499');
    assert.equal(await fs.readFile(f.source.xml,'utf8'),initial+suffix+anchor(74)+'</i>');
  }
});

test('slow live commits halve later batches only in this window and preserve pending order',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const run=async (slow,hasPeers)=>{
    const f=await setup(t),backlog=new Set(),sizes=[];
    const read=async()=>{backlog.clear();sizes.length=0;await f.ingest.readDanmaku(f.store.get('SELECT * FROM sources WHERE id=?',f.source.id),backlog,hasPeers);};
    const index=f.ingest.indexChatBatch.bind(f.ingest);
    f.ingest.indexChatBatch=(...args)=>{
      sizes.push(args[6].length);
      const pos=index(...args);now+=slow?24:1;
      return pos;
    };
    const text=Array.from({length:5300},(_,i)=>message(1+i/10000,String(i))).join('');
    await fs.writeFile(f.source.xml,header+text);
    await read();
    assert.equal(Math.max(...sizes),512);
    await read();
    assert.equal(Math.max(...sizes),slow?256:512);
    for(let i=0;i<24&&backlog.size;i++)await read();
    assert.equal(f.ingest.xmlStates.get(f.source.id).lookahead,undefined);
    assert.equal(f.wait(),4096);
    const queued=f.store.all('SELECT data FROM bili_chat_wait ORDER BY rowid').map(r=>JSON.parse(r.data).text);
    const visible=f.rows().map(r=>r.text);
    await fs.appendFile(f.source.xml,text);
    await read();
    assert.equal(Math.max(...sizes),512);
    assert.equal(sizes.length===1,slow && hasPeers);
    await fs.appendFile(f.source.xml,message(3,'追加'));
    for(let i=0;i<24&&backlog.size;i++)await read();
    assert.equal(f.store.get('SELECT xmlpos FROM sources').xmlpos,Buffer.byteLength(header+text+text+message(3,'追加')));
    assert.equal(f.rows().at(-1).text,'追加');
    return {queued,visible};
  };
  const normal=await run(false,true);
  assert.deepEqual(await run(true,true),normal);
  assert.deepEqual(await run(true,false),normal);
});

test('the live 90s cutoff and 4096 pending slots are shared across batches and room turns',async t=>{
  const text=Array.from({length:6000},(_,i)=>message(Math.floor(i/50),String(i))).join('');
  for (const backlog of [undefined,new Set()]) {
    const f=await setup(t);
    await f.add(header+message(0,'已有消息'));
    assert.equal(f.wait(),1);
    const all=f.store.all.bind(f.store);
    let queueReads=0;
    f.store.all=(sql,...args)=>{
      if(sql.includes('SELECT data FROM bili_chat_wait'))queueReads++;
      return all(sql,...args);
    };
    await fs.appendFile(f.source.xml,text);
    const bytes=Buffer.byteLength(header+message(0,'已有消息')+text);
    const source=()=>f.store.get('SELECT * FROM sources WHERE id=?',f.source.id);
    for(let i=0;i<16 && source().xmlpos<bytes;i++)await f.ingest.readDanmaku(source(),backlog);
    assert.equal(source().xmlpos,bytes);
    assert.equal(queueReads,1);
    // At 119s the first 30 seconds expire. Keep the earliest 4096 of the
    // remaining 4500 in arrival order, then release the overflow.
    assert.equal(f.wait(),4096);
    const rows=f.rows().map(m=>m.text);
    assert.deepEqual(rows,['已有消息',...Array.from({length:1500},(_,i)=>String(i)),
      ...Array.from({length:404},(_,i)=>String(i+5596))]);
    f.seal(121);
    await f.add('</i>');
    assert.equal(f.wait(),0);
    assert.equal(f.rows().length,6001);
    assert.equal(f.store.get('SELECT count(*) n FROM bili_chat_cleanup').n,0);
  }
});

test('appending while a room yields preserves each observed receipt group and split UTF-8 tail',async t=>{
  const initial=header+Array.from({length:5200},(_,i)=>message(.08+i/50,String(i))).join('');
  const parts=[Buffer.from(initial)];
  for(let n=0;n<8;n++)parts.push(Buffer.from(Array.from({length:10},(_,k)=>
    message(104+(n*10+k+.5)/50,'追加'+(n*10+k))).join('')));
  const extra=Buffer.from(message(105.7,'分割汉字'));
  const cut=extra.indexOf('汉')+1;
  parts.splice(2,0,extra.subarray(0,cut),extra.subarray(cut));
  async function collect(backlog) {
    const f=await setup(t);
    const read=()=>f.ingest.readDanmaku(f.store.get('SELECT * FROM sources WHERE id=?',f.source.id),backlog);
    for(const part of parts){await fs.appendFile(f.source.xml,part);await read();}
    for(let i=0;i<32 && backlog?.size;i++){backlog.clear();await read();}
    assert.equal(f.store.get('SELECT xmlpos FROM sources').xmlpos,Buffer.concat(parts).length);
    const state=f.ingest.xmlStates.get(f.source.id);
    assert.equal(state.growth,undefined);assert.equal(state.lookahead,undefined);
    const waiting=f.store.all('SELECT data FROM bili_chat_wait ORDER BY rowid').map(row=>JSON.parse(row.data).text);
    const visible=f.rows().map(row=>row.text);
    assert.equal(visible.length+waiting.length,5281);
    // The split receipt at 105.7s arrives before a few earlier timestamps.
    // The original one-read-per-flush run expires through index 781.
    assert.equal(waiting.length,4091);
    assert.equal(waiting[0],'782');
    assert.equal(waiting.at(-1),'追加79');
    assert.ok([...visible,...waiting].includes('分割汉字'));
    return {visible,waiting};
  }
  assert.deepEqual(await collect(new Set()),await collect(undefined));
});

test('growth alone cannot reuse pending clock samples when the unread XML was rewritten',async t=>{
  const f=await setup(t);
  const body=header+base+Array.from({length:3500},(_,i)=>message(6,'空档'+i)).join('')+
    anchor(12,2.04)+anchor(13,3.04)+anchor(14,4.04);
  const read=()=>f.ingest.readDanmaku(f.store.get('SELECT * FROM sources WHERE id=?',f.source.id),new Set());
  await fs.writeFile(f.source.xml,body);
  await read();
  const offset=f.store.get('SELECT xmlpos FROM sources').xmlpos;
  const state=f.ingest.xmlStates.get(f.source.id),old=state.lookahead;
  assert.ok(old);assert.ok(f.rows().every(row=>row.type==='cb-gap'));
  const changed=Buffer.concat([Buffer.from(body).subarray(0,offset),
    Buffer.from(message(6,'已改写')+anchor(6)+anchor(7)+' '.repeat(Buffer.byteLength(body)))]);
  await fs.writeFile(f.source.xml,changed);
  await read();
  assert.notEqual(state.lookahead,old);
  const row=f.store.get("SELECT * FROM danmaku WHERE text='已改写'");
  assert.equal(row.type,'d');assert.equal(row.time,16);
  assert.deepEqual(await fs.readFile(f.source.xml),changed);
});

test('plain p records preserve entities, short fields and the last duplicate attribute',()=>{
  for (const [attrs,expected] of [
    ['p=""',{p:''}],
    ['p="1&#44;2&amp;3&quot;"',{p:'1,2&3"'}],
    ['p="1" p="2"',{p:'2'}],
    ['p="1" user="观众" p="3"',{p:'3',user:'观众'}],
    ['p="unfinished',{}]
  ]) {
    assert.deepEqual(xmlAttributes(attrs),expected);
    assert.equal(clockedTime(attrs,9),undefined);
  }
  assert.equal(clockedTime('cb="gap" p="3&#44;1" user="p=&quot;7"',9),12);
  assert.equal(clockedTime('p="1" cb="1" p="3"',9),undefined);
});

test('short chat records cannot inherit color or sender from a previous receipt',async t=>{
  const f=await setup(t);
  await f.add('<i><d p="1,1,25,1234,0,0,44,0,extra">A</d><d p="2">B</d>'+
    '<d p="3,1,25,5432,0,0,55">C</d><d p="4,1,25,">D</d>'+
    '<d p="5&#44;1,25,99,0,0,66,0">E</d>');
  const rows=f.store.all('SELECT text,color,uid FROM danmaku LEFT JOIN danmaku_senders ON id=message ORDER BY time');
  assert.deepEqual(rows.map(row=>[row.text,row.color,row.uid]),[
    ['A','1234','44'],['B','16777215',null],['C','5432','55'],['D','16777215',null],['E','99','66']
  ]);
});
