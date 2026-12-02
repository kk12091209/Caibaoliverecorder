import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../server/store.js';
import {LinkmicIndex} from '../server/linkmic.js';
import {mergeRadioTimeline} from '../server/radio-roster.js';
import {DouyinRecorder} from '../server/douyin-recorder.js';
import {FLV_HEADER} from '../server/ingest.js';
import {flvTag} from './helpers/source-stream-fixture.js';
import {seiTag} from './helpers/linkmic-sei.js';

const meta={roomId:'111',ownerId:'1234',webRid:'567',radio:true,streaming:true,name:'房主',stream:{url:'https://fixture.invalid/video.flv'}};
const roster=(id='201',linkId='1_a',name='甲')=>({channel:'111',seatCount:8,participants:[{id,linkId,name,position:1,muted:true,avatarUrl:'https://images.douyinpic.com/'+id+'.jpg?signature=ephemeral'}]});
const radio=(linkId,time,grids)=>seiTag({app_data:{ver:3,interactive_scene:5,sub_scene:5,ui_layout:27,canvas:{width:360,height:640},channel_id:'111',grids:grids??[{p:1,type:2,uid_str:linkId,talk:1}]}},100,time);

test('a new layout needs matching room, layout and seats before it can replace the native picture',()=>{
  const main={position:0,linkId:'owner',host:true},guest={position:29,linkId:'new',speaking:true};
  const frame={time:2,end:4,layout:'douyin-radio',layoutId:77,channel:'111',participants:[main,guest]};
  const old={time:0,end:8,layoutId:27,channel:'111',seatCount:8,participants:[main]};
  const current={...old,time:2,end:3,layoutId:77,seatCount:29,participants:[main,{...guest,linkId:'previous',name:'旧嘉宾'}]};
  const options={verifiedRoom:true};
  const unrelated=mergeRadioTimeline([frame],[old],'source',options);
  assert.ok(unrelated.every(event=>event.end<=2));
  const merged=mergeRadioTimeline([frame],[current],'source',options);
  assert.equal(merged.length,1);
  assert.equal(merged[0].seatCount,29);
  assert.equal(merged[0].end,3);
  assert.equal(merged[0].participants[1].name,undefined);
  assert.deepEqual(mergeRadioTimeline([frame],[{...current,participants:[]}],'source',options),[]);
});
async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-radio-timeline-'));
  const store=new Store(root),requests=[];
  const resolver={async room(){return meta;},radioRoster(){const d=Promise.withResolvers();requests.push(d);return d.promise;}};
  const avatars={async capture(source,channel,p){
    const hash='a'.repeat(64);store.run('UPDATE linkmic_people SET avatar=? WHERE source=? AND channel=? AND link_id=? AND id=?',hash,source.id,channel,p.linkId,p.id);
  }};
  const index=new LinkmicIndex(store,{resolver,avatars});store.linkmic=index;
  t.after(async()=>{await index.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  const session=store.createSession({status:'recording'}),file=path.join(root,'originals','fixture.flv');await fs.mkdir(path.dirname(file),{recursive:true});
  const source=store.addSource(session.id,file,0);
  store.run('UPDATE sources SET duration=60 WHERE id=?',source.id);
  return {root,store,index,source,session,file,requests,resolver};
}
function at(index,session,time){return index.events(session.id,time,time+.01).find(e=>e.time<=time && time<e.end);}
async function until(f){for(let i=0;i<100;i++){if(f())return;await delay(10)}throw Error('录制回归等待超时');}

test('verified radio saves only newly observed people on the written media clock and bounds stalled or late lookups',async t=>{
  const {index,store,source,session,requests}=await fixture(t);let wall=0;
  const signal=new AbortController(),capture=index.watchRadio(source,meta,{now:()=>wall,signal:signal.signal,syntheticRadioVideo:true});
  const step=time=>{wall=time*1000;capture.advance(time);};
  step(0);step(2);requests[0].resolve(roster());await capture.pending;
  step(4);assert.equal(at(index,session,1),undefined);
  const first=at(index,session,2.5);assert.equal(first.syntheticRadioVideo,true);assert.equal(first.participants[0].name,'甲');
  assert.match(first.participants[0].avatarUrl,/^\/api\/sessions\//);
  step(5);step(6);requests[1].resolve(roster('202','1_b','乙'));await capture.pending;step(8);
  assert.equal(at(index,session,5.5).participants[0].name,'甲');
  assert.equal(at(index,session,6.5).participants[0].name,'乙');
  step(10);requests[2].resolve({channel:'111',seatCount:8,participants:[]});await capture.pending;step(11);
  assert.deepEqual(at(index,session,10.5).participants,[]);
  step(15);requests[3].resolve(roster());await capture.pending;step(16);
  wall=30000;capture.advance(17);requests[4].resolve(null);await capture.pending;
  assert.equal(at(index,session,16.5),undefined);
  step(36);const pending=capture.pending;index.finishRadio(source.id);requests[5].resolve(roster('203','1_c','过期'));await pending;
  assert.ok(!JSON.stringify(store.all('SELECT data FROM radio_rosters')).includes('ephemeral'));
  assert.ok(!JSON.stringify(index.events(session.id)).includes('过期'));
});

test('closed legacy radio is reindexed from the FLV without fetching names; later rosters match only time, channel and link ID',async t=>{
  const {file,index,store,session,requests,source}=await fixture(t);
  await fs.writeFile(file,Buffer.concat([FLV_HEADER,radio('1_a',0),radio('1_a',2),radio('1_other',4),radio('',6,[]),radio('1_ignore',8,[{p:1,type:1,uid_str:'1_ignore'}])]));
  store.run('UPDATE sources SET closed=2 WHERE id=?',source.id);
  store.setting('linkmic-index:'+source.id,{version:9,complete:true});
  store.run('INSERT INTO linkmic_frames VALUES(?,?,?,?)',source.id,0,6,'{"participants":[]}');
  await index.ensure(session.id);assert.equal(requests.length,0);
  assert.equal(at(index,session,1).layout,'douyin-radio');assert.equal(at(index,session,1).participants[0].name,undefined);
  const add=(start,end,channel='111')=>store.run('INSERT INTO radio_rosters VALUES(?,?,?,?)',source.id,start,end,JSON.stringify({...roster(),channel}));
  store.setting('recording-radio:'+source.id,{syntheticRadioVideo:false,verifiedRoom:true});
  add(2,3,'222');add(3,20);assert.equal(at(index,session,2.5).participants[0].name,undefined);
  assert.equal(at(index,session,3.5).participants[0].name,'甲');
  assert.equal(at(index,session,3.5).participants[0].speaking,true);assert.equal(at(index,session,3.5).participants[0].muted,true);
  const next=at(index,session,4.5).participants[0];assert.equal(next.linkId,'1_other');assert.equal(next.name,undefined);assert.equal(next.avatarUrl,undefined);
  assert.deepEqual(at(index,session,6.2).participants,[]);
  assert.equal(at(index,session,9).mode,undefined);assert.equal(at(index,session,16),undefined);
  assert.equal(requests.length,0);
});

test('recording a video FLV without a radio room flag waits for matching on-disk SEI, then records contemporaneous roster',async t=>{
  const {store,requests,resolver,index}=await fixture(t);let controller,clock=0;
  const roomInfo={...meta,radio:false};resolver.room=async()=>roomInfo;
  const header=flvTag(9,0,24,{header:true});header[20]=3;
  const rec=new DouyinRecorder(store,{resolver,now:()=>clock,streamUrl:s=>s,pollMs:3600000,chat:{start(){},async stop(){},async close(){}},
    request:async()=>new Response(new ReadableStream({start(c){controller=c;c.enqueue(Buffer.concat([FLV_HEADER,header,flvTag(9,0,24,{key:true}),radio('1_a',1)]));}}))});
  try{
    rec.start();await rec.add({webRid:meta.webRid});
    const room=rec.room(meta.webRid);await until(()=>room.progress?.mediaMs===1000);
    assert.equal(requests.length,0);const source=store.get('SELECT * FROM sources WHERE id=?',room.sourceId);
    await index.scan(source);clock=2000;controller.enqueue(flvTag(9,2000,24,{key:true}));await until(()=>requests.length===1);
    requests[0].resolve(roster());await index.radioCaptures.get(source.id).pending;
    clock=3000;controller.enqueue(flvTag(9,3000,24,{key:true}));await until(()=>room.progress?.mediaMs===3000);
    await rec.stopRoom(meta.webRid);assert.equal(index.radioCaptures.size,0);
    const r=store.get('SELECT time,end,data FROM radio_rosters WHERE source=?',source.id);
    assert.equal(r.time,2);assert.equal(r.end,3);assert.equal(JSON.parse(r.data).participants[0].name,'甲');
    assert.ok((await fs.stat(source.path)).size>100);
  }finally{await rec.close();}
});

test('optional radio metadata persistence failure leaves the media source available',async t=>{
  const {store,index,source,resolver}=await fixture(t),real=store.setting.bind(store);
  store.setting=(key,...rest)=>{if(key.startsWith('recording-radio:')&&rest.length)throw Error('只读测试');return real(key,...rest);};
  const signal=new AbortController().signal;assert.equal(index.watchRadio(source,meta,{signal}),null);
  const capture=index.watchRadio(source,{...meta,radio:false},{signal});assert.doesNotThrow(()=>capture.confirmSei({layout:'douyin-radio',channel:meta.roomId}));index.finishRadio(source.id);
  const bytes=Buffer.concat([FLV_HEADER,flvTag(9,0,24,{header:true}),flvTag(9,0,24,{key:true}),flvTag(9,1100,24,{key:true})]);
  const rec=new DouyinRecorder(store,{resolver,pollMs:3600000,streamUrl:s=>s,request:async()=>new Response(bytes),
    chat:{start(){},async stop(){},async close(){}}});
  try{
    rec.start();await rec.add({webRid:meta.webRid});const room=rec.room(meta.webRid);await room.active;
    const saved=store.sources(room.session)[0];
    assert.equal(saved.closed,1);assert.equal(saved.error,'');assert.deepEqual(await fs.readFile(saved.path),bytes);
  }finally{await rec.close();}
});

test('switching to a camera discards an in-flight roster and halts polling until the verified radio layout returns',async t=>{
  const {store,index,source,session,requests}=await fixture(t);let wall=0;
  const capture=index.watchRadio(source,meta,{now:()=>wall,signal:new AbortController().signal});
  capture.advance(0);const first=capture.pending;
  capture.confirmSei({platform:'douyin',participants:[]});requests[0].resolve(roster());await first;
  wall=7000;capture.advance(7);assert.equal(requests.length,1);assert.equal(at(index,session,6),undefined);
  capture.confirmSei({platform:'douyin',layout:'douyin-radio',channel:meta.roomId});
  wall=8000;capture.advance(8);requests[1].resolve(roster());await capture.pending;
  wall=9000;capture.advance(9);assert.equal(at(index,session,8.5).participants[0].id,'201');
  assert.equal(store.get('SELECT COUNT(*) AS n FROM radio_rosters WHERE source=?',source.id).n,1);
});

test('new SEI identities coalesce into a rate-limited roster refresh without waiting for the normal poll',async t=>{
  const {index,source,requests}=await fixture(t);let wall=0;
  const capture=index.watchRadio(source,meta,{now:()=>wall,signal:new AbortController().signal});
  const observe=(time,...ids)=>capture.confirmSei({platform:'douyin',layout:'douyin-radio',channel:meta.roomId,participants:ids.map(linkId=>({linkId}))},time);
  const step=time=>{wall=time*1000;capture.advance(time);};
  observe(0,'1_a');step(0.01);
  assert.equal(requests.length,1);
  requests[0].resolve(roster());await capture.pending;
  step(.6);observe(.6,'1_a','1_b');
  step(.7);observe(.7,'1_a','1_b','1_c');
  step(1);assert.equal(requests.length,1);
  step(1.22);assert.equal(requests.length,2);
  observe(.65,'1_a','stale');assert.deepEqual([...capture.links],['1_a','1_b','1_c']);
  step(1.6);observe(1.6,'1_a','1_b','1_c','1_d');
  step(2);assert.equal(requests.length,2);
  requests[1].resolve({...roster(),participants:['1_a','1_b','1_c','1_d'].map((linkId,position)=>({id:String(201+position),linkId,position}))});
  await capture.pending;
  step(3);assert.equal(requests.length,2);
  step(6.3);assert.equal(requests.length,3);
  requests[2].resolve(null);await capture.pending;
});
