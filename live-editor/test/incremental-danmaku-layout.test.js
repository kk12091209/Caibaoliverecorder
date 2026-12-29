import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {Store} from '../server/store.js';
import {RenderPipeline,layoutComments,layoutCommentsAsync,visibleComments} from '../server/render-plan.js';
import {scrollingTracks} from '../shared/danmaku-tracks.js';
import {danmakuGeometry,danmakuDuration} from '../shared/danmaku-style.js';

const messages=Array.from({length:1200},(_,i)=>({id:String(i).padStart(5,'0'),type:'d',time:Math.floor(i/60),text:'弹幕'+(i%7)+'测试'.repeat(i%12),color:String(16777215-i)}));
const styles=[
  {size:.6,opacity:100,speed:1,fps:60,areaTop:0,areaHeight:1},
  {size:1.5,opacity:80,speed:.5,fps:30,areaTop:.6,areaHeight:1/3},
  {size:5,opacity:100,speed:2,fps:60,areaTop:0,areaHeight:1/3},
];
// Version 9 intentionally improves dense placement. These snapshots are also
// guarded by the independent motion oracle and overlap baselines in dense-danmaku.
const hashes=['8c697c1a52a1f5132135b74faeb4d23a3e227b758adf4e58010c1d4c7476e2de','ac1f071cb4cc0d6bd137a6ca0c4b3d12798809c679a21ad3d1be8dc7c88f148d','a410d2e0c8b48c3e0018ea6c30ccdcc3947d64012ccce147448ac272d7930820'];

test('dense layout v9 golden fixtures remain stable across resumable track batches',async()=>{
  for(let i=0;i<styles.length;i++){
    const options={width:1920,height:1080,style:styles[i],rate:50},full=layoutComments(messages,options);
    assert.equal(createHash('sha256').update(JSON.stringify(full)).digest('hex'),hashes[i]);
    let resumed=[];const state={};
    for(let from=0;from<messages.length;from+=37)resumed.push(...await layoutCommentsAsync(messages.slice(from,from+37),{...options,state}));
    assert.deepEqual(resumed,full);assert.equal(resumed.length,1000);
  }
});

async function fixture(t,{rules=false}={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bili-layout-delta-')),store=new Store(root),session=store.createSession();
  if(!rules){store.chatRules.close();store.chatRules=null;}
  const pipeline=new RenderPipeline({store},()=>''),geometry={width:1920,height:1080,style:styles[0]};
  const add=(rows)=>store.transaction(()=>{for(const m of rows)store.run('INSERT INTO danmaku VALUES(?,?,?,?,?,?,?,?)',m.id,session.id,'source',m.time,'viewer',m.text,m.type??'d',m.color??'16777215');});
  const all=()=>store.all(`SELECT d.rowid AS rowid,d.*,EXISTS(SELECT 1 FROM danmaku_filters f WHERE f.message=d.id AND f.reason='lottery') AS lottery,
    EXISTS(SELECT 1 FROM danmaku_filters f WHERE f.message=d.id AND f.reason IN ('length','repeat')) AS policyFiltered FROM danmaku d WHERE session=? ORDER BY rowid`,session.id);
  t.after(async()=>{store.close();await fs.rm(root,{recursive:true,force:true});});
  return {root,store,session,pipeline,add,all,geometry,layout:()=>pipeline.layout(session.id,undefined,50,geometry)};
}

test('append reads only new rows, preserves the rate boundary and leaves old published arrays immutable',async t=>{
  const f=await fixture(t);f.add(messages.slice(0,37));const first=await f.layout(),saved=JSON.stringify(first);
  for(let from=37;from<messages.length;from+=83){
    const delta=messages.slice(from,from+83);f.add(delta);const actual=await f.layout();
    assert.equal(f.pipeline.lastLayoutWork.incremental,true);assert.equal(f.pipeline.lastLayoutWork.readRows,delta.length);
    assert.deepEqual(actual,layoutComments(f.all(),{...f.geometry,rate:50}));
  }
  assert.equal(JSON.stringify(first),saved);
  const cached=await f.layout();assert.equal(await f.layout(),cached);
});

test('late arrival and an earlier ID at an equal timestamp rebuild the complete canonical layout',async t=>{
  for(const late of [{id:'late',time:2,text:'迟到'}, {id:'00000a',time:0,text:'同秒插入'}]){
    const f=await fixture(t);f.add(messages.slice(0,600));await f.layout();f.add([late]);const actual=await f.layout();
    assert.equal(f.pipeline.lastLayoutWork.incremental,false);assert.deepEqual(actual,layoutComments(f.all(),f.geometry));
  }
});

test('late packets reflow a whole second with its rate limit, live tracks and immutable prefix',async t=>{
  const f=await fixture(t);
  f.add(Array.from({length:3600},(_,i)=>({...messages[i%1200],id:String(10000+i),time:Math.floor(i/60)})));
  const before=await f.layout(),saved=JSON.stringify(before);
  f.add([{id:'00001',time:56,text:'同秒先到'}, {id:'extra',time:59.9,text:'超额'}]);
  const after=await f.layout(),work=f.pipeline.lastLayoutWork;
  assert.equal(work.reused,56*50);
  assert.ok(work.readRows<250);
  assert.equal(after[work.reused-1],before[work.reused-1]);
  assert.equal(after[work.reused].id,'00001');
  assert.equal(after.length,before.length);
  assert.equal(JSON.stringify(before),saved);
  assert.deepEqual(after,layoutComments(f.all(),f.geometry));
  assert.deepEqual(visibleComments(after,{excluded:['00001']},56,57),
    after.filter(m=>m.end>56&&m.time<57&&m.id!=='00001'));
  f.add([{id:'last',time:60,text:'恢复顺序写入'}]);
  assert.deepEqual(await f.layout(),layoutComments(f.all(),f.geometry));
  assert.equal(f.pipeline.lastLayoutWork.readRows,1);
});

test('local text and marker edits preserve the raw track even at the start; filters and explicit resets rebuild it',async t=>{
  const f=await fixture(t),id=f.session.id;
  f.add(Array.from({length:2300},(_,i)=>({id:String(i),time:i/10,text:'消息'+i})));
  f.geometry.highlighted=[];
  const first=await f.layout();
  for(const change of [
    {highlighted:['2261']},
    {messageEdits:{'2243':{user:'改名',text:'修正文案'}}},
    {highlighted:[],messageEdits:{}}
  ]){
    Object.assign(f.geometry,change);
    f.pipeline.preparationPlans.set(id,{});
    f.pipeline.invalidate(id,{keepLayout:true});
    assert.equal(f.pipeline.preparationPlans.has(id),false);
    const updated=await f.layout();
    assert.equal(updated[0],first[0]);
    assert.ok(f.pipeline.lastLayoutWork.laidOut<=60);
    assert.deepEqual(updated,layoutComments(f.all(),f.geometry));
  }
  f.geometry.highlighted=['1','2261'];
  const marked=await f.layout();
  assert.deepEqual(marked,layoutComments(f.all(),f.geometry));
  assert.equal(f.pipeline.lastLayoutWork.readRows,2);
  assert.equal(marked[1000],first[1000]);
  for(const reset of [
    ()=>f.store.run("INSERT INTO danmaku_filters VALUES('2250','repeat')"),
    ()=>f.pipeline.invalidate(id)
  ]){
    reset();
    assert.deepEqual(await f.layout(),layoutComments(f.all(),f.geometry));
    assert.equal(f.pipeline.lastLayoutWork.readRows,2302); // full input plus the two marked originals
  }
});

test('text updates, replacement, deletion and filter changes cannot reuse an old checkpoint',async t=>{
  const f=await fixture(t);f.add(messages.slice(0,120));await f.layout();
  for(const mutate of [
    ()=>f.store.run("UPDATE danmaku SET text='修改',color='123' WHERE id='00000'"),
    ()=>f.store.run("INSERT OR REPLACE INTO danmaku SELECT id,session,source,time,user,'替换',type,color FROM danmaku WHERE id='00001'"),
    ()=>f.store.run("DELETE FROM danmaku WHERE id='00002'"),
    ()=>f.store.run("INSERT INTO danmaku_filters VALUES('00003','repeat')"),
    ()=>f.store.run("UPDATE danmaku_filters SET reason='lottery' WHERE message='00003'"),
    ()=>f.store.run("DELETE FROM danmaku_filters WHERE message='00003'"),
  ]){mutate();const actual=await f.layout();assert.equal(f.pipeline.lastLayoutWork.incremental,false);assert.deepEqual(actual,layoutComments(f.all(),f.geometry));}
});

test('other SQLite connection edits invalidate a checkpoint even without local triggers',async t=>{
  const f=await fixture(t);f.add(messages.slice(0,100));await f.layout();
  const external=new DatabaseSync(path.join(f.root,'editor.sqlite'));
  try{external.exec("UPDATE danmaku SET text='外部修正' WHERE id='00000'");}finally{external.close();}
  const actual=await f.layout();assert.equal(f.pipeline.lastLayoutWork.incremental,false);assert.deepEqual(actual,layoutComments(f.all(),f.geometry));
});

test('style changes and repeat-policy retractions reflow without losing original messages',async t=>{
  const f=await fixture(t,{rules:true});
  f.add(Array.from({length:4},(_,i)=>({id:'repeat'+i,time:i,text:'重复测试'})));const before=await f.layout();assert.equal(before.length,4);
  f.add([{id:'repeat4',time:4,text:'重复测试'}]);const retracted=await f.layout();assert.equal(retracted.length,1);assert.equal(f.all().length,5);
  assert.equal(f.pipeline.lastLayoutWork.incremental,false);assert.deepEqual(retracted,layoutComments(f.all(),f.geometry));
  f.geometry.style=styles[1];assert.deepEqual(await f.layout(),layoutComments(f.all(),f.geometry));assert.equal(f.pipeline.lastLayoutWork.incremental,false);
});

test('cancelled or invalidated async layout does not overwrite a good checkpoint',async t=>{
  const f=await fixture(t);f.add(messages.slice(0,10));const first=await f.layout();
  f.add(messages.slice(10));const controller=new AbortController();
  const operation=f.pipeline.layout(f.session.id,controller.signal,50,f.geometry);controller.abort();
  await assert.rejects(operation,error=>error.code==='PREP_CANCELLED');assert.equal(f.pipeline.layouts.get(f.session.id).messages,first);
  assert.deepEqual(await f.layout(),layoutComments(f.all(),f.geometry));
});

test('empty and entirely filtered checkpoints still accept the next normal append',async t=>{
  const f=await fixture(t);assert.deepEqual(await f.layout(),[]);
  f.add([{id:'gift',time:100,text:'礼物',type:'gift'}]);assert.deepEqual(await f.layout(),[]);
  f.add([{id:'normal',time:1,text:'正常弹幕'}]);assert.deepEqual(await f.layout(),layoutComments(f.all(),f.geometry));
  assert.equal(f.pipeline.lastLayoutWork.incremental,true);
});

test('historical mutation during a yielded read cannot publish an inconsistent checkpoint',async t=>{
  const f=await fixture(t);f.add(messages.slice(0,10));const first=await f.layout();f.add(messages.slice(10));
  const all=f.store.all.bind(f.store);let changed=false;
  f.store.all=(sql,...args)=>{
    const rows=all(sql,...args);
    if(!changed&&sql.includes('SELECT d.rowid AS rowid,d.*')){changed=true;setImmediate(()=>f.store.run("UPDATE danmaku SET text='读取期间改变' WHERE id='00000'"));}
    return rows;
  };
  await assert.rejects(f.layout(),{code:'PREP_STALE'});assert.equal(f.pipeline.layouts.get(f.session.id).messages,first);
  assert.deepEqual(await f.layout(),layoutComments(f.all(),f.geometry));
});

test('standalone layouts retain legacy ordering for numeric and omitted IDs',()=>{
  const options={width:1920,height:1080,style:styles[0]};
  for(const rows of [[{id:2},{id:10},{id:1}],[{id:'b'},{},{id:'a'},{}]]){
    const input=rows.map(m=>({...m,time:0,text:'测试',type:'d'}));
    const ordered=input.slice().sort((a,b)=>a.time-b.time||(a.id<b.id?-1:a.id>b.id?1:0));
    const expected=scrollingTracks(ordered,{...options,...danmakuGeometry(1080,styles[0]),duration:danmakuDuration(styles[0])});
    assert.deepEqual(layoutComments(input,options),expected);
  }
});

test('another session can clean gaps and change its filters while this layout is being built or reused',async t=>{
  const f=await fixture(t),other=f.store.createSession();
  f.add(messages.slice(0,80));
  const insert=(id,type='d')=>f.store.run('INSERT INTO danmaku VALUES(?,?,?,?,?,?,?,?)',
    id,other.id,'other',30,'other',id,type,'1');
  insert('gap','cb-gap');insert('visible');
  const all=f.store.all.bind(f.store);let scheduled=false;
  f.store.all=(sql,...args)=>{
    const batch=all(sql,...args);
    if(!scheduled&&sql.includes('SELECT d.rowid AS rowid,d.*')){
      scheduled=true;
      setImmediate(()=>f.store.run("DELETE FROM danmaku WHERE id='gap'"));
    }
    return batch;
  };
  const layout=await f.layout();
  assert.ok(scheduled);
  assert.equal(f.store.get("SELECT id FROM danmaku WHERE id='gap'"),undefined);
  f.store.run("INSERT INTO danmaku_filters VALUES('visible','lottery')");
  assert.equal(await f.layout(),layout);
  f.store.run("UPDATE danmaku_filters SET reason='length' WHERE message='visible'");
  f.store.run("UPDATE danmaku SET text='changed' WHERE id='visible'");
  f.store.run("DELETE FROM danmaku_filters WHERE message='visible'");
  assert.equal(await f.layout(),layout);
  assert.deepEqual(layout,layoutComments(f.all(),f.geometry));
});

test('moving messages, replacing keys and reassigning filters invalidate both participating sessions',async t=>{
  const f=await fixture(t),other=f.store.createSession();
  const both=async()=>[await f.layout(),await f.pipeline.layout(other.id,undefined,50,f.geometry)];
  f.add(messages.slice(0,4));
  f.store.run('INSERT INTO danmaku VALUES(?,?,?,?,?,?,?,?)','other',other.id,'s',11,'u','b','d','1');
  let old=await both();
  for(const change of [
    ()=>f.store.run("UPDATE danmaku SET session=? WHERE id='00001'",other.id),
    ()=>f.store.run("INSERT OR REPLACE INTO danmaku SELECT id,?,source,time,user,'new',type,color FROM danmaku WHERE id='00001'",f.session.id),
    ()=>{f.store.run("INSERT INTO danmaku_filters VALUES('00002','length')");},
    ()=>f.store.run("UPDATE danmaku_filters SET message='other' WHERE message='00002'")
  ]){
    change();
    const current=await both();
    assert.notEqual(current[0],old[0]);
    assert.deepEqual(current[0],layoutComments(f.all(),f.geometry));
    if(!f.store.get("SELECT 1 FROM danmaku_filters WHERE message='00002'")) assert.notEqual(current[1],old[1]);
    old=current;
  }
  assert.equal(old[1].length,0);
});

test('recording before the first layout needs no change triggers, even if the first read is rolled back',async t=>{
  const f=await fixture(t),id=f.session.id;
  const count=()=>f.store.get("SELECT COUNT(*) AS n FROM sqlite_temp_master WHERE type='trigger' AND name LIKE 'layout_%'").n;
  f.add(messages.slice(0,3));
  assert.equal(count(),0);
  f.store.db.exec('SAVEPOINT first_read');
  const temporary=f.store.layoutVersion(id);
  assert.ok(count()>0);
  assert.equal(f.store.layoutVersion(id),temporary);
  f.store.db.exec('ROLLBACK TO first_read; RELEASE first_read');
  assert.equal(count(),0);
  f.store.run("UPDATE danmaku SET text='回滚后的修改' WHERE id='00000'");
  const restored=f.store.layoutVersion(id);
  assert.notEqual(restored,temporary);
  assert.ok(count()>0);
  const layout=await f.layout();
  assert.deepEqual(layout,layoutComments(f.all(),f.geometry));
  f.store.run("UPDATE danmaku SET text='重新跟踪' WHERE id='00000'");
  assert.notEqual(f.store.layoutVersion(id),restored);
  assert.deepEqual(await f.layout(),layoutComments(f.all(),f.geometry));
});

test('first layout tracking survives a commit and sees previously prepared writers',async t=>{
  const f=await fixture(t),id=f.session.id;
  const write=f.store.db.prepare('INSERT INTO danmaku VALUES(?,?,?,?,?,?,?,?)');
  write.run('first',id,'s',0,'u','一','d','1');
  let version;
  f.store.transaction(()=>{version=f.store.layoutVersion(id);});
  assert.equal(f.store.layoutVersion(id),version);
  const before=await f.layout();
  write.run('second',id,'s',1,'u','二','d','1');
  assert.equal(f.store.layoutAppends(id),1);
  const after=await f.layout();
  assert.notEqual(before,after);
  assert.deepEqual(after,layoutComments(f.all(),f.geometry));
});

test('evicting a rarely used layout revision cannot turn an old snapshot into a hit',async t=>{
  const f=await fixture(t);f.add(messages.slice(0,2));
  const old=await f.layout();
  for(let i=0;i<600;i++)f.store.layoutVersion('other-'+i);
  f.store.run("UPDATE danmaku SET text='新内容' WHERE id='00000'");
  const updated=await f.layout();
  assert.notEqual(old,updated);
  assert.deepEqual(updated,layoutComments(f.all(),f.geometry));
});

test('peer inserts skip the local count scan, but an explicit older rowid forces a full read',async t=>{
  const f=await fixture(t),other=f.store.createSession();
  const insert=f.store.db.prepare('INSERT INTO danmaku(rowid,id,session,source,time,user,text,type,color) VALUES(?,?,?,?,?,?,?,?,?)');
  const put=(n,room)=>insert.run(n,String(n),room,'s',n,'user','text'+n,'d','1');
  put(10,f.session.id);
  const initial=await f.layout(),get=f.store.get.bind(f.store);
  let scans=0;
  f.store.get=(sql,...values)=>{
    if(sql.includes('FROM danmaku WHERE session=?')) scans++;
    return get(sql,...values);
  };
  put(20,other.id);
  assert.equal(await f.layout(),initial);
  assert.equal(scans,0);
  put(5,f.session.id);
  assert.deepEqual(await f.layout(),layoutComments(f.all(),f.geometry));
  assert.equal(f.pipeline.lastLayoutWork.incremental,false);
  assert.equal(f.pipeline.lastLayoutWork.readRows,2);
});

test('in-flight appends survive a yield and rollback cannot publish a phantom row',async t=>{
  const f=await fixture(t);f.add(messages.slice(0,5));
  const all=f.store.all.bind(f.store);
  let scheduled=false;
  f.store.all=(sql,...args)=>{
    const batch=all(sql,...args);
    if(!scheduled&&sql.includes('SELECT d.rowid AS rowid,d.*')){
      scheduled=true;
      setImmediate(()=>f.add([messages[5]]));
    }
    return batch;
  };
  assert.equal((await f.layout()).length,5);
  const stable=await f.layout();
  assert.equal(stable.length,6);
  assert.equal(f.pipeline.lastLayoutWork.readRows,1);
  f.store.db.exec('BEGIN');
  try{
    f.store.run('INSERT INTO danmaku VALUES(?,?,?,?,?,?,?,?)','rollback',f.session.id,'s',11,'u','pending','d','1');
    assert.equal((await f.layout()).length,7);
  }finally{f.store.db.exec('ROLLBACK');}
  assert.equal(await f.layout(),stable);
  assert.deepEqual(stable,layoutComments(f.all(),f.geometry));
});

test('append counters distinguish backfilled rowids from committed appends after rollback',async t=>{
  const f=await fixture(t);
  const id=f.session.id;
  const insert=(rowid,key,time)=>f.store.run(
    'INSERT INTO danmaku(rowid,id,session,source,time,user,text,type,color) VALUES(?,?,?,?,?,?,?,?,?)',
    rowid,key,id,'source',time,'viewer',key,'d','16777215');
  insert(1,'first',0);insert(4,'fourth',3);
  const first=await f.layout();
  assert.throws(()=>f.store.transaction(()=>{insert(5,'rollback',4);throw Error('rollback');}),/rollback/);
  assert.equal(await f.layout(),first);
  insert(2,'second',1);insert(5,'fifth',4);
  assert.deepEqual(await f.layout(),layoutComments(f.all(),f.geometry));
  assert.equal(f.pipeline.lastLayoutWork.incremental,false);
  assert.throws(()=>f.store.transaction(()=>{insert(6,'again',5);throw Error('rollback');}),/rollback/);
  insert(6,'sixth',5);
  assert.deepEqual(await f.layout(),layoutComments(f.all(),f.geometry));
  assert.equal(f.pipeline.lastLayoutWork.readRows,1);
  insert(3,'third',2);
  assert.deepEqual(await f.layout(),layoutComments(f.all(),f.geometry));
  assert.equal(first.length,2);
});
