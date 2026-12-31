import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {DouyinRecorder,chatXml} from '../server/douyin-recorder.js';
import {RecordingPolicy} from '../server/recording-policy.js';
import {DouyinFlv} from '../server/douyin-flv.js';
import {Store} from '../server/store.js';
import {Ingestor,FLV_HEADER,tags,timestamp} from '../server/ingest.js';
import {flvTag} from './helpers/source-stream-fixture.js';
import {MultiPlatformRecorder} from '../server/multi-platform-recorder.js';
import {EventEmitter} from 'node:events';
import {DouyinChat} from '../server/douyin-chat.js';
import {recorderStatusDetails} from '../src/recorder-status.js';
import {PlatformCredentials} from '../server/platform-credentials.js';
import {PlatformCookieValidation} from '../server/platform-cookie-validation.js';
import {DouyinResolver} from '../server/douyin-room.js';
import {douyinFixture,testProtection} from './credential-fixtures.js';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check){for(let n=0;n<200;n++){if(check())return;await delay(5);}assert.fail('operation did not settle');}
const encoded=()=>Buffer.concat([FLV_HEADER,flvTag(9,123000,24,{header:true}),flvTag(8,123000,8,{header:true}),flvTag(9,123000,24,{key:true}),flvTag(8,123020,8),flvTag(9,124000,24,{key:true}),flvTag(9,125000,24,{key:true})]);
async function fixture(t,options={}){
 // Windows can advertise a short TEMP alias. Use the same canonical
 // parent for exclusive creation and the final containment check.
 const temporary=await fs.realpath(os.tmpdir());
 const root=await fs.mkdtemp(path.join(temporary,'douyin-recorder-test-')),store=new Store(root),writes=[],controls=[];
 const metadata={webRid:'123',roomId:'7691637058724547364',name:'主播',title:'直播',streaming:true,stream:{url:'https://pull-test.douyincdn.com/stream.flv'},cookie:'ttwid=private',userUniqueId:'123456789'};
 const state={metadata,failure:false,streams:0};
 const chat={start(key,details,callbacks){writes.push({key,details,callbacks});},async stop(key){const item=writes.find(item=>item.key===key);if(item&&!item.stopped){item.stopped=true;await item.callbacks.write({messages:[{id:'chat1',text:'正常&聊天',user:'观众"',color:'16777215',time:0.5}],density:[{second:0,count:1000,kept:1}]});}},async close(){}};
 const recorder=new DouyinRecorder(store,{pollMs:60000,chat,now:Date.now,resolver:{async room(){if(state.failure)throw new Error('API unknown');return {...state.metadata};}},
  request:async(url,{signal})=>{state.streams++;return new Response(new ReadableStream({start(controller){controls.push(controller);controller.enqueue(encoded());signal.addEventListener('abort',()=>{try{controller.close();}catch{}},{once:true});}}));},...options});
 t.after(async()=>{
  await recorder.close();store.close();
  assert.equal(path.dirname(root),temporary);
  assert.equal(await fs.realpath(root),root);
  assert.match(path.basename(root),/^douyin-recorder-test-/);
  await fs.rm(root,{recursive:true,force:true});
 });
 return {root,store,recorder,state,writes,controls};
}
test('FLV normalization changes timestamps only, preserving every compressed packet byte',()=>{
 const input=encoded(),normalizer=new DouyinFlv(),blocks=[];for(let i=0;i<input.length;i+=7)blocks.push(...normalizer.feed(input.subarray(i,i+7)));normalizer.finish();
 const output=Buffer.concat(blocks),before=tags(input.subarray(13)).items,after=tags(output.subarray(13)).items;
 assert.equal(output.length,input.length);assert.deepEqual(after.map(item=>timestamp(item.tag)),[0,0,0,20,1000,2000]);
 for(let i=0;i<before.length;i++){assert.deepEqual(before[i].tag.subarray(11),after[i].tag.subarray(11));}assert.equal(normalizer.duration,2);
 const bad=encoded();bad[24]=0x1c;assert.throws(()=>new DouyinFlv().feed(bad),/H.264/);
});

test('规则更新保留正在写入的抖音录制，下播收尾后只移除监控',async t=>{
 const f=await fixture(t);
 f.state.metadata.ownerId='900';
 f.recorder.policy=new RecordingPolicy(f.store,{channel:()=>'beta'});
 await f.recorder.policy.restore();
 f.recorder.start();await f.recorder.add({webRid:'123'},true);
 await until(()=>f.recorder.rooms[0]?.recording);
 const session=f.store.sessions()[0],source=f.store.sources(session.id)[0];
 await f.recorder.policy.apply('beta',{revision:2,entries:[{platform:'douyin',uid:'900'}]});
 await f.recorder.poll(true);
 assert.equal(f.recorder.rooms[0]?.policyPending,true);
 assert.equal(f.recorder.rooms[0]?.recording,true);
 assert.equal(f.state.streams,1);
 await assert.rejects(f.recorder.add({webRid:'123'},true),/限制录制/);
 f.state.metadata.streaming=false;await f.recorder.poll(true);
 assert.deepEqual(f.recorder.rooms,[]);
 assert.ok((await fs.stat(source.path)).size>13);
 assert.equal(f.store.sources(session.id)[0].closed,1);
});

test('Douyin recorder logs safe connection diagnostics and first persistence without disrupting the active video',async t=>{
 const f=await fixture(t),events=[];f.store.diagnostics={record:(...args)=>events.push(args)};
 f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>f.writes.length>0);
 const notify=f.writes[0].callbacks.status;
 notify('retry',{reason:'http',stage:'upgrade',code:403,elapsedMs:200,retryMs:3000,cookie:'private-cookie'});
 assert.match(f.recorder.rooms[0].chatError,/重试/);assert.equal(f.recorder.rooms[0].recording,true);
 notify('first-frame',{stage:'receive'});assert.equal(f.recorder.rooms[0].chatError,'');notify('first-write',{stage:'write'});
 const lines=events.filter(([source])=>source==='抖音弹幕').map(([,line])=>line).join('\n');
 assert.match(lines,/WebSocket 握手.*代码 403.*3\.0 秒后重试/);assert.match(lines,/首个有效数据包/);assert.match(lines,/写入原始记录/);assert.doesNotMatch(lines,/private-cookie/);
});
test('actual chat writes reach the room snapshot and UI, survive reconnects and do not carry into the next capture',async t=>{
 const workers=[],chat=new DouyinChat({createWorker:()=>{
  const worker=new EventEmitter();workers.push(worker);
  worker.postMessage=message=>{if(message.type==='stop')queueMicrotask(()=>worker.emit('message',{type:'stopped',key:message.key}));};
  worker.terminate=async()=>worker.emit('exit',0);return worker;
 }});
 const f=await fixture(t,{chat});f.recorder.start();await f.recorder.add({webRid:'123'},true);
 await until(()=>f.recorder.rooms[0]?.recording&&chat.clients.size===1);
 const key=[...chat.clients.keys()][0],worker=workers.at(-1);
 const label=()=>recorderStatusDetails({douyinOnline:true},f.recorder.rooms)[1].rooms[0].chat;
 assert.equal(label(),'待确认');
 worker.emit('message',{type:'status',key,status:'connected'});assert.equal(label(),'已连接');
 worker.emit('message',{type:'status',key,status:'first-comment'});assert.equal(label(),'已连接');
 worker.emit('message',{type:'batch',key,id:1,density:[],messages:[{id:'observed-1',text:'上报测试',user:'观众',time:.5,color:'16777215'}]});
 await until(()=>chat.snapshot(key)?.written);assert.equal(label(),'已连接');
 const session=f.store.sessions()[0],source=f.store.sources(session.id)[0];assert.match(await fs.readFile(source.xml,'utf8'),/上报测试/);
 worker.emit('message',{type:'status',key,status:'retry',stage:'receive',reason:'close'});assert.equal(label(),'未连接');
 assert.equal(f.recorder.rooms[0].recording,true);assert.equal(f.state.streams,1,'chat reconnect does not restart video');
 for(const status of ['connecting','connected'])worker.emit('message',{type:'status',key,status});assert.equal(label(),'已连接');
 worker.emit('message',{type:'batch',key,id:2,density:[],messages:[{id:'observed-2',text:'重连后的弹幕',user:'观众',time:1,color:'16777215'}]});
 await until(()=>chat.snapshot(key)?.written);assert.equal(label(),'已连接');
 const client=chat.clients.get(key),persist=client.write;client.write=async()=>{throw Error('simulated disk failure');};
 worker.emit('message',{type:'batch',key,id:3,density:[],messages:[{id:'failed',text:'无法写入的测试弹幕',user:'观众',time:1.1,color:'16777215'}]});
 await until(()=>chat.snapshot(key)?.writeFailed);assert.equal(label(),'已连接');assert.match(f.recorder.rooms[0].chatError,/保存失败/);assert.equal(f.recorder.rooms[0].recording,true);
 client.write=persist;worker.emit('message',{type:'batch',key,id:4,density:[],messages:[{id:'recovered',text:'恢复写入的弹幕',user:'观众',time:1.2,color:'16777215'}]});
 await until(()=>!chat.snapshot(key)?.writeFailed);assert.equal(label(),'已连接');assert.equal(f.recorder.rooms[0].chatError,'');
 await f.recorder.stopRoom('123');assert.equal(f.recorder.rooms[0].chatStatus,null);assert.equal(chat.snapshot(key),null);
 const video=await fs.readFile(source.path),before=tags(encoded().subarray(13)).items,after=tags(video.subarray(13)).items;
 assert.equal(video.length,encoded().length);for(let i=0;i<before.length;i++)assert.deepEqual(after[i].tag.subarray(11),before[i].tag.subarray(11));
 await f.recorder.startRoom('123');await until(()=>chat.clients.size===1);assert.notEqual([...chat.clients.keys()][0],key);
 assert.equal(f.recorder.rooms[0].chatStatus.connection,'connecting');assert.equal(f.recorder.rooms[0].chatStatus.written,false);
});
test('Douyin records in its own originals namespace, indexes continuous chunks and drains final chat on stop',async t=>{
 const f=await fixture(t);f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>f.recorder.rooms[0].recording);
 const session=f.store.sessions()[0];assert.equal(session.room,0);await assert.rejects(f.store.deleteSession(session.id,true),/录制|结束/);
 await f.recorder.stopRoom('douyin:123');const ingest=new Ingestor(f.store);await ingest.tick();await ingest.tick();
 const source=f.store.sources(session.id)[0];assert.equal(source.closed,2);assert.equal(source.error,'');assert.equal(source.duration,2);assert.ok(source.path.includes(path.join('originals','douyin','123')));
 assert.equal(f.store.messages(session.id)[0].user,'观众"');assert.equal(f.store.messages(session.id)[0].text,'正常&聊天');assert.equal(f.store.get('SELECT extra FROM danmaku_density').extra,999);
 assert.equal(f.store.get('SELECT count(*) n FROM chunks').n,3);assert.equal(f.store.session(session.id).status,'finishing');
 assert.equal(f.recorder.rooms[0].recordingEnabled,false);assert.equal(JSON.stringify(f.recorder.rooms).includes('ttwid'),false);assert.equal(JSON.stringify(f.store.setting('douyin-rooms')).includes('private'),false);
});

test('official CDN to public IP and subsequent IP redirects record the same H.264/AAC stream without cookies',async t=>{
 const calls=[];let cancelled=0;
 const f=await fixture(t,{request:async(url,options)=>{
  calls.push({url,options});
  const next=calls.length===1?'http://111.2.123.206/origin.flv?token=sample':calls.length===2?'http://111.2.123.207/origin.flv?token=sample':null;
  if(next)return new Response(new ReadableStream({cancel(){cancelled++;}}),{status:302,headers:{location:next}});
  return new Response(new ReadableStream({start(controller){controller.enqueue(encoded());options.signal.addEventListener('abort',()=>controller.close(),{once:true});}}),{headers:{'content-type':'video/x-flv'}});
 }});
 f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>f.recorder.rooms[0].recording);await f.recorder.stopRoom('123');
 assert.deepEqual(calls.map(call=>new URL(call.url).hostname),['pull-test.douyincdn.com','111.2.123.206','111.2.123.207']);assert.equal(cancelled,2);
 for(const {options}of calls){assert.equal(options.redirect,'manual');assert.equal(new Headers(options.headers).has('cookie'),false);assert.equal(new Headers(options.headers).has('authorization'),false);}
 const source=f.store.sources(f.store.sessions()[0].id)[0],video=await fs.readFile(source.path);assert.equal(video.length,encoded().length);assert.equal(source.error,'');
 const before=tags(encoded().subarray(13)).items,after=tags(video.subarray(13)).items;
 for(let i=0;i<before.length;i++)assert.deepEqual(after[i].tag.subarray(11),before[i].tag.subarray(11));
});

test('unsafe redirect is rejected before a second request or creating a recording source',async t=>{
 for(const target of ['http://127.0.0.1/video.flv','http://[::1]/video.flv','https://untrusted.test/video.flv'])await t.test(target,async t=>{
  const calls=[];const f=await fixture(t,{request:async url=>{calls.push(url);return new Response(null,{status:302,headers:{location:target}});}});
  f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>!f.recorder.room('123').active);
  assert.equal(calls.length,1);assert.equal(f.store.sessions().length,0);assert.match(f.recorder.rooms[0].error,/重试/);
 });
});

test('redirect loops remain bounded and do not create empty recording material',async t=>{
 let requests=0;const f=await fixture(t,{request:async()=>{requests++;return new Response(null,{status:307,headers:{location:'http://111.2.123.206/loop.flv'}});}});
 f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>!f.recorder.room('123').active);
 assert.equal(requests,6);assert.equal(f.store.sessions().length,0);
});
test('offline monitoring, manual start and auto flags remain independent; stopped monitors do not start unexpectedly',async t=>{
 const f=await fixture(t);f.state.metadata.streaming=false;f.recorder.start();await f.recorder.add({webRid:'123'},true);assert.equal(f.recorder.rooms[0].recordingEnabled,true);assert.equal(f.state.streams,0);
 await f.recorder.stopRoom('douyin:123');f.state.metadata.streaming=true;await f.recorder.poll(true);assert.equal(f.state.streams,0);
 await f.recorder.startRoom('douyin:123');await until(()=>f.recorder.rooms[0].recording);await f.recorder.setAuto('douyin:123',false);assert.equal(f.recorder.rooms[0].recording,true);
 await f.recorder.stopRoom('douyin:123');assert.equal(f.recorder.rooms[0].recording,false);
});
test('an API failure cannot mark a live recording ended; stream reconnect shares one session',async t=>{
 const f=await fixture(t);f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>f.recorder.rooms[0].recording);const session=f.store.sessions()[0];
 f.state.failure=true;await f.recorder.poll(true);assert.equal(f.recorder.rooms[0].streaming,true);assert.equal(f.recorder.rooms[0].recording,true);
 f.controls[0].close();await until(()=>!f.recorder.room('123').active);f.state.failure=false;f.recorder.room('123').retryAt=0;await f.recorder.poll(true);await until(()=>f.state.streams===2&&f.recorder.rooms[0].recording);
 assert.equal(f.store.sessions().length,1);assert.equal(f.store.sources(session.id).length,2);await f.recorder.stopRoom('123');
});
test('confirmed offline ends recording, and a later broadcast creates a new session',async t=>{
 const f=await fixture(t);f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>f.recorder.rooms[0].recording);const id=f.store.sessions()[0].id;
 f.state.metadata.streaming=false;await f.recorder.poll(true);assert.equal(f.store.session(id).status,'finishing');assert.equal(f.recorder.rooms[0].recording,false);
 f.state.metadata={...f.state.metadata,roomId:'7691637058724547365',streaming:true};f.recorder.room('123').retryAt=0;await f.recorder.poll(true);await until(()=>f.recorder.rooms[0].recording);assert.equal(f.store.sessions().length,2);
});
test('deleting a finished Douyin material removes originals, chunks and platform metadata but retains exported videos',async t=>{
 const f=await fixture(t);f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>f.recorder.rooms[0].recording);await f.recorder.stopRoom('123');const session=f.store.sessions()[0],ingest=new Ingestor(f.store);await ingest.tick();await ingest.tick();
 const source=f.store.sources(session.id)[0],chunks=f.store.all('SELECT path FROM chunks WHERE source=?',source.id);f.store.run("UPDATE sessions SET status='finished' WHERE id=?",session.id);f.store.run("UPDATE source_storage SET status='blocked' WHERE source=?",source.id);
 const output=path.join(f.root,'已导出.mp4');await fs.writeFile(output,'exported');f.store.run("INSERT INTO jobs(id,session,status,file,data) VALUES('output',?,'done',?,?)",session.id,output,JSON.stringify({scope:'full',output:{danmaku:output}}));
 await f.store.deleteSession(session.id,true);assert.equal(f.store.setting('douyin-session:'+session.id),undefined);assert.ok((await fs.stat(output)).isFile());
 for(const file of [source.path,source.xml,...chunks.map(chunk=>chunk.path)])await assert.rejects(fs.stat(file),{code:'ENOENT'});
});
test('service close finalizes own writers and preserves enabled monitor settings for restart',async t=>{
 const f=await fixture(t);f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>f.recorder.rooms[0].recording);assert.equal(await f.recorder.pauseIdle(),false);
 await f.recorder.close();assert.equal(f.store.sources(f.store.sessions()[0].id)[0].closed,1);assert.equal(f.store.setting('douyin-rooms')[0].enabled,true);
 const restarted=new DouyinRecorder(f.store,{chat:{close:async()=>{}},resolver:{room:async()=>({...f.state.metadata,streaming:false})}});restarted.start();await restarted.polling;assert.equal(restarted.rooms[0].recordingEnabled,true);await restarted.close();
});
test('facade routes Douyin string namespace without touching Bilibili APIs',async t=>{
 const f=await fixture(t),calls=[];const recorder=new MultiPlatformRecorder(f.store,{executable:'',douyin:{resolver:{room:async()=>({...f.state.metadata,streaming:false})},chat:{close:async()=>{}}}});
 const bili={roomId:123,recording:false,autoRecord:true,autoRecordForThisSession:true};
 recorder.bilibili.api=async(route,body)=>{calls.push({route,body});return route==='room'?[bili]:null;};recorder.bilibili.online=true;recorder.bilibili.rooms=[bili];recorder.douyin.start();
 t.after(()=>recorder.close());await recorder.addRoom({url:'https://live.douyin.com/123'});assert.equal(calls.length,0);assert.equal(recorder.rooms.length,2);assert.equal(recorder.rooms[1].roomId,'douyin:123');
 await recorder.action('douyin:123','stop');assert.equal(calls.length,0);await recorder.action('123','auto',{enabled:true});assert.ok(calls.some(call=>call.route==='room/123/config'));
});
test('XML serialization escapes user/content attributes and strips invalid control characters',()=>{
 const result=chatXml({messages:[{time:1.5,text:'<script>\u0000&',user:'"',id:'2',color:'16777215'}],density:[{second:1,count:100,kept:1}]});assert.ok(result.includes('&lt;script&gt;&amp;'));assert.ok(result.includes('user="&quot;"'));assert.equal(result.includes('\u0000'),false);
});
test('stopping while a line has returned headers but no video cancels without enrolling an empty source',async t=>{
 const f=await fixture(t,{request:async(url,{signal})=>new Response(new ReadableStream({start(controller){signal.addEventListener('abort',()=>controller.close(),{once:true});}}))});
 f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>f.recorder.room('123').active);
 assert.equal(f.recorder.rooms[0].recording,false);await f.recorder.stopRoom('123');
 assert.equal(f.store.sessions().length,0);assert.equal(f.recorder.room('123').active,null);
});
test('delayed chat credentials do not hold up the video or attach chat after the user stops',async t=>{
 const f=await fixture(t);
 let release;
 f.recorder.resolver.cookie=()=>new Promise(resolve=>{release=resolve;});
 f.recorder.start();await f.recorder.add({webRid:'123'},true);
 await until(()=>f.recorder.room('123').progress?.mediaMs>=2000);
 assert.equal(f.writes.length,0);
 const source=f.store.sources(f.recorder.room('123').session)[0];
 assert.ok((await fs.stat(source.path)).size>13);
 await f.recorder.stopRoom('123');
 release({cookie:'',userUniqueId:'123'});await delay(0);
 assert.equal(f.writes.length,0);assert.equal(f.recorder.rooms[0].recording,false);
});
test('turning auto recording off while offline disables monitoring; manual start can still record the current broadcast',async t=>{
 const f=await fixture(t);f.state.metadata.streaming=false;f.recorder.start();await f.recorder.add({webRid:'123'},true);await f.recorder.setAuto('123',false);assert.equal(f.recorder.rooms[0].recordingEnabled,false);
 f.state.metadata.streaming=true;await f.recorder.poll(true);assert.equal(f.state.streams,0);await f.recorder.startRoom('123');await until(()=>f.recorder.rooms[0].recording);assert.equal(f.recorder.rooms[0].autoRecord,false);await f.recorder.stopRoom('123');
});

test('monitoring reschedules after a transient persistence failure without changing stopped intent',async t=>{
 const f=await fixture(t,{pollMs:5});f.state.metadata.streaming=false;
 await f.recorder.add({webRid:'123'},false);
 const original=f.recorder.save.bind(f.recorder);let failures=3,attempts=0;
 f.recorder.save=()=>{attempts++;if(failures-->0)throw Object.assign(new Error('temporary disk failure'),{code:'EIO'});return original();};
 f.recorder.start();await until(()=>attempts>=5);
 assert.ok(f.recorder.timer||f.recorder.polling);assert.equal(f.recorder.rooms[0].recordingEnabled,false);assert.equal(f.state.streams,0);
});
test('a month of offline checks and network failures recovers without losing a user stop',async t=>{
 let now=Date.now();const f=await fixture(t,{now:()=>now});f.state.metadata.streaming=false;
 f.recorder.start();await f.recorder.add({webRid:'123'},false);
 for(let day=0;day<31;day++){now+=86400000;f.state.failure=day%3!==0;await f.recorder.poll();assert.equal(f.recorder.rooms[0].recordingEnabled,false);}
 f.state.failure=false;f.state.metadata.streaming=true;now+=86400000;await f.recorder.poll();assert.equal(f.state.streams,0);
 await f.recorder.startRoom('123');await until(()=>f.recorder.rooms[0].recording);assert.equal(f.state.streams,1);
});

test('clear timestamp/codec transitions preserve valid prefix and reconnect in the same session without poisoning its index',async t=>{
 const f=await fixture(t);f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>f.recorder.rooms[0].recording);
 const session=f.store.sessions()[0].id;
 for(const change of ['reset','forward','codec','end']){
  const controller=f.controls.at(-1),room=f.recorder.entries.get('123'),before=f.state.streams;
  let bad=flvTag(9,change==='forward'?999999:0,60,{key:true});
  if(change==='codec'){bad=flvTag(9,0,24,{header:true});bad[18]^=1;}
  if(change==='end'){bad=flvTag(9,0,8);bad[12]=2;}
  controller.enqueue(Buffer.concat([flvTag(9,126000,60,{key:true}),bad]));
  await until(()=>!room.active);assert.equal(room.blocked,undefined);assert.match(room.recoveryReason,/正在恢复/);assert.ok(room.retryAt>Date.now());
  const previous=f.store.sources(session).at(-1);assert.equal(previous.error,'');assert.equal(previous.closed,1);
  const content=await fs.readFile(previous.path),times=tags(content.subarray(13)).items.filter(x=>x.tag[12]===1).map(x=>timestamp(x.tag));
  assert.deepEqual(times,[0,20,1000,2000,3000]);
  room.retryAt=0;await f.recorder.poll(true);await until(()=>f.state.streams>before&&room.recording);
  assert.equal(f.store.sessions().length,1);assert.equal(room.session,session);
 }
 await f.recorder.stopRoom('douyin:123');const ingest=new Ingestor(f.store);await ingest.tick();await ingest.tick();
 for(const source of f.store.sources(session)){assert.equal(source.error,'');assert.equal(source.closed,2);assert.ok(source.duration>=2);}
});
test('video progress watchdog reconnects when audio/bytes continue; a stopped user intent cancels recovery',async t=>{
 let now=Date.now();const f=await fixture(t,{now:()=>now,watchdogMs:5,mediaIdleMs:1000,idleMs:5000});
 f.recorder.start();await f.recorder.add({webRid:'123'},true);
 const room=f.recorder.entries.get('123');await until(()=>room.progress?.mediaMs===2000);
 // The recording flag precedes the first asynchronous write. Wait for that
 // write, then prove audio has advanced before expiring the video clock.
 now+=500;f.controls[0].enqueue(flvTag(8,126000,20));await until(()=>room.progress?.mediaMs===3000);
 now+=600;
 await until(()=>!room.active);assert.match(room.recoveryReason,/恢复/);assert.equal(room.blocked,undefined);
 const count=f.state.streams;await f.recorder.stopRoom('douyin:123');assert.equal(room.recoveryTimer,null);now+=30000;await f.recorder.poll(true);assert.equal(f.state.streams,count);assert.equal(room.recording,false);
});
test('automatic recovery timer re-queries room address and starts a new source; repeated switches back off',async t=>{
 const f=await fixture(t);f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>f.recorder.rooms[0].recording);
 const room=f.recorder.entries.get('123'),start=Date.now();f.controls[0].enqueue(flvTag(9,0,60,{key:true}));await until(()=>!room.active);
 f.state.metadata.stream={url:'https://pull-test.douyincdn.com/new-state.flv'};
 await delay(1150);await until(()=>f.state.streams===2&&room.recording);assert.ok(Date.now()-start<3000);assert.equal(f.store.sources(room.session).length,2);
 f.controls[1].enqueue(flvTag(9,0,60,{key:true}));await until(()=>!room.active);assert.equal(room.recoveryFailures,2);assert.ok(room.retryAt-Date.now()>1500);
});
test('a clean EOF retries on its own deadline even when a 15 s live check ran just before it',async t=>{
  let now=Date.now();
  const f=await fixture(t,{now:()=>now});
  f.recorder.start();
  await f.recorder.add({webRid:'123'});
  const room=f.recorder.room('123');
  await until(()=>room.progress?.mediaMs===2000);
  const id=room.session;
  t.mock.timers.enable({apis:['setTimeout']});
  f.controls[0].close();
  await room.active;
  assert.equal(f.store.session(id).status,'waiting');
  now+=2000;t.mock.timers.tick(2000);
  await f.recorder.poll(true);
  assert.equal(f.state.streams,1);
  assert.equal(room.nextPoll,now+1000);
  f.state.metadata.stream={url:'https://pull-test.douyincdn.com/refreshed.flv'};
  now+=1000;t.mock.timers.tick(1000);
  await f.recorder.polling;
  t.mock.timers.reset();
  await until(()=>f.state.streams===2&&room.recording);
  assert.equal(room.session,id);
  assert.equal(f.store.sources(id).length,2);
  assert.equal(room.recoveryTimer,null);
});

test('stopped rooms skip network lookups but local finalization and attached followers remain active',async t=>{
  const f=await fixture(t);
  f.recorder.start();
  await f.recorder.add({webRid:'123'},false);
  let checks=0;
  f.recorder.resolver.room=async()=>{checks++;return {...f.state.metadata};};
  const room=f.recorder.room('123');
  room.nextPoll=0;
  const session=f.store.createSession({status:'waiting'});
  room.pendingSourceClose={session:session.id};
  await f.recorder.poll();
  assert.equal(checks,0);
  assert.equal(f.store.session(session.id).status,'finishing');
  await f.recorder.acquireFollow('42',f.state.metadata);
  await until(()=>room.recording);
  await f.recorder.poll(true);
  assert.equal(checks,1);
  await f.recorder.releaseFollow('42','123');
  await f.recorder.poll(true);
  assert.equal(checks,1);
  assert.equal(room.recording,false);
});

test('stable written video clears same-broadcast route penalties without switching a running recording',async t=>{
  let now=Date.now();
  const inputs=[], attempted=[];
  const f=await fixture(t,{now:()=>now,request:async(url,{signal})=>{
    attempted.push(new URL(url).pathname);
    return new Response(new ReadableStream({start(controller){
      inputs.push(controller);
      controller.enqueue(encoded());
      signal.addEventListener('abort',()=>{try{controller.close();}catch{}},{once:true});
    }}));
  }});
  f.state.metadata.streams=['/primary.flv','/backup.flv'].map(name=>({url:'https://pull-test.douyincdn.com'+name}));
  f.recorder.start();
  await f.recorder.add({webRid:'123'});
  const room=f.recorder.room('123');
  await until(()=>room.progress?.mediaMs===2000);
  inputs[0].close();
  await room.active;
  now+=5000;
  await f.recorder.poll(true);
  await until(()=>room.progress?.mediaMs===2000);
  for(let i=1;i<=3;i++){
    now+=10000;
    inputs[1].enqueue(flvTag(9,125000+10000*i,24,{key:true}));
    await until(()=>room.progress?.mediaMs===2000+10000*i);
  }
  await f.recorder.poll(true);
  assert.deepEqual(attempted,['/primary.flv','/backup.flv']);
  inputs[1].close();
  await room.active;
  now+=5000;
  await f.recorder.poll(true);
  await until(()=>room.progress?.mediaMs===2000);
  assert.deepEqual(attempted,['/primary.flv','/backup.flv','/primary.flv']);
});
test('normal AV interleave and repeated headers are continuous; a flood of frozen timestamps is bounded before index budget',()=>{
 const normalizer=new DouyinFlv();normalizer.feed(encoded());
 assert.doesNotThrow(()=>normalizer.feed(Buffer.concat([flvTag(9,0,24,{header:true}),flvTag(8,0,8,{header:true}),flvTag(8,124980,20),flvTag(9,125040,60),flvTag(9,125020,60),flvTag(9,125080,60)])));
 assert.equal(normalizer.duration,2.08);
 let frozenBytes=0;assert.throws(()=>{for(let i=0;i<20;i++){frozenBytes+=1024*1024;normalizer.feed(flvTag(9,125080,1024*1024));}},error=>error.code==='DOUYIN_STREAM_CHANGE');assert.ok(frozenBytes<32*1024*1024);
});
test('credential changes reauthenticate chat and retain ongoing video; gifts written by the updated channel reach XML',async t=>{
 const f=await fixture(t),updates=[];f.recorder.chat.update=(...args)=>updates.push(args);
 f.recorder.start();await f.recorder.add({webRid:'123'},true);await until(()=>f.recorder.rooms[0].recording);const sourceId=f.recorder.entries.get('123').sourceId;
 f.recorder.resolver.cookie=async()=>({cookie:'sessionid=synthetic-new',userUniqueId:'77'});await f.recorder.applyCredentials();
 assert.equal(updates.length,1);assert.equal(updates[0][0],sourceId);assert.equal(updates[0][1].cookie,'sessionid=synthetic-new');assert.equal(updates[0][2].reauthenticate,true);assert.equal(f.state.streams,1);assert.equal(f.recorder.rooms[0].recording,true);
 await f.writes[0].callbacks.write({messages:[],density:[],gifts:[{id:'gift-one',time:1,user:'观众',giftId:'1',name:'小心心',count:1,totalPrice:1,icon:''}]});
 f.recorder.resolver.cookie=async()=>{throw new Error('visitor unavailable');};await assert.rejects(f.recorder.applyCredentials());assert.equal(updates.at(-1)[1].cookie,'');assert.equal(f.recorder.rooms[0].recording,true);
 f.state.metadata={...f.state.metadata,cookie:'sessionid=synthetic-retried',userUniqueId:'88'};
 await f.recorder.poll(true);assert.equal(updates.at(-1)[1].cookie,'sessionid=synthetic-retried');assert.equal(updates.at(-1)[2].reauthenticate,true,'retry actually changes the active connection, not only its next reconnect');assert.equal(f.state.streams,1);
 await f.recorder.stopRoom('douyin:123');const ingest=new Ingestor(f.store);await ingest.tick();assert.equal(f.store.get('SELECT count(*) n FROM gift_events').n,1);
});
test('confirmed Douyin expiry reconnects chat anonymously while the same video source and XML keep growing',async t=>{
 const f=await fixture(t),updates=[];
 const credentials=await new PlatformCredentials(f.root,{protection:testProtection(),store:f.store}).initialize();
 await credentials.save('douyin',douyinFixture);
 const resolver=new DouyinResolver({credentials,request:async(url,options)=>{
   if(new URL(url).pathname==='/webcast/user/me/'){
     assert.equal(options.headers.Cookie,douyinFixture);
     return Response.json({status_code:20003,data:{message:"User doesn't login"}});
   }
   assert.equal(new Headers(options.headers).has('cookie'),false);
   return new Response('',{headers:{'Set-Cookie':'ttwid=anonymous-visitor; Path=/'}});
 }});
 f.recorder.resolver.cookie=resolver.cookie.bind(resolver);
 f.recorder.chat.update=(...args)=>updates.push(args);
 const validation=new PlatformCookieValidation(credentials,new Map([['douyin',{
   verifyCookie:options=>resolver.verifyCookie(options),applySavedCredentials:()=>f.recorder.applyCredentials(),
 }]]));
 t.after(async()=>{validation.close();await credentials.close();});
 f.recorder.start();
 await f.recorder.add({webRid:'123'},true);
 await until(()=>f.writes.length>0&&f.recorder.entries.get('123').progress?.mediaMs>=2000);
 const room=f.recorder.entries.get('123'),sourceId=room.sourceId;
 assert.equal(f.writes[0].details.cookie,douyinFixture);

 let resolveRoom;
 f.recorder.resolver.room=()=>new Promise(resolve=>{resolveRoom=resolve;});
 const oldPoll=f.recorder.poll(true);
 await validation.tick();
 resolveRoom({...f.state.metadata,cookie:douyinFixture,streaming:false});
 await oldPoll;
 assert.deepEqual(updates.map(([key,details,options])=>[key,details.cookie,options.reauthenticate]),[[sourceId,'ttwid=anonymous-visitor',true]]);
 assert.equal(room.sourceId,sourceId);
 assert.equal(room.recording,true);
 f.controls[0].enqueue(flvTag(9,126000,24,{key:true}));
 await until(()=>room.progress.mediaMs>=3000);
 await f.writes[0].callbacks.write({messages:[{id:'anonymous',text:'匿名接续后的弹幕',user:'',color:'16777215',time:2.5}],density:[],gifts:[]});
 await credentials.save('douyin',douyinFixture);
 await f.recorder.applyCredentials();
 assert.equal(updates.at(-1)[1].cookie,douyinFixture);
 await credentials.remove('douyin');
 await f.recorder.applyCredentials();
 assert.equal(updates.at(-1)[1].cookie,'ttwid=anonymous-visitor');
 assert.deepEqual(credentials.warnings(),[]);
 assert.equal(room.sourceId,sourceId);
 assert.equal(room.recording,true);
 await f.recorder.stopRoom('123');
 assert.equal(f.state.streams,1);
 const source=f.store.sources(f.store.sessions()[0].id)[0];
 assert.match(await fs.readFile(source.xml,'utf8'),/匿名接续后的弹幕/);
});

test('a failed Douyin camera FLV switches to mixed HLS and persists one decodable recording with its chat', async t => {
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg', ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
  const segment = execFileSync(ffmpeg, ['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=160x90:rate=12',
    '-f','lavfi','-i','sine=sample_rate=44100','-t','2','-threads','1','-c:v','libx264','-g','12','-c:a','aac','-f','mpegts','pipe:1']);
  const base = 'https://pull-test.douyincdn.com', requests = [];
  let playlistReads = 0;
  const resolver = new DouyinResolver({ request:async url => String(url) === 'https://live.douyin.com/'
    ? new Response('page',{headers:{'set-cookie':'ttwid=test'}})
    : Response.json({status_code:0, data:{data:[{id_str:'901', status:2, owner:{id_str:'456'}, stream_url:{
      pull_datas:{camera:{
        extension:{game_clip:{x:0,y:.25,w:.5,h:.5},camera_clip:{x:.75,y:.25,w:.25,h:1/3}},
        stream_data:{data:{origin:{main:{flv:base + '/camera.flv', sdk_params:{VCodec:'h264'}}}}}
      }}, hls_pull_url:base + '/mixed.m3u8'
    }}]}}) });
  const f = await fixture(t, {resolver, ffmpeg, request:async (url, options) => {
    requests.push(new URL(url).pathname);
    assert.equal(new Headers(options.headers).has('cookie'), false);
    if (url === base + '/camera.flv') return new Response(null,{status:503});
    if (url === base + '/mixed.m3u8') return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\npart.ts\n' + (playlistReads++ ? '#EXT-X-ENDLIST' : ''));
    assert.equal(url, base + '/part.ts');
    return new Response(segment);
  }});
  f.recorder.start();
  await f.recorder.add({webRid:'123'});
  const room = f.recorder.entries.get('123');
  await room.active;
  assert.deepEqual(requests,['/camera.flv','/mixed.m3u8','/part.ts','/mixed.m3u8']);
  assert.equal(f.store.sessions().length,1);
  const [source] = f.store.sources(room.session);
  assert.equal(f.store.sources(room.session).length,1);
  assert.equal(source.error,'');
  assert.ok(!f.store.setting('recording-camera:' + source.id));
  assert.match(await fs.readFile(source.xml,'utf8'),/正常&amp;聊天/);
  const metadata = JSON.parse(execFileSync(ffprobe,['-v','error','-show_format','-show_streams','-of','json',source.path]));
  assert.deepEqual(metadata.streams.map(s=>s.codec_name),['h264','aac']);
  assert.ok(Math.abs(Number(metadata.format.duration) - 2) < 0.3, metadata.format.duration);
  execFileSync(ffmpeg,['-v','error','-i',source.path,'-f','null','-']);
});

test('an early recovery callback keeps its deadline instead of missing a stream switch until the next scan',async t=>{
  let now=Date.now();
  const f=await fixture(t,{now:()=>now});
  f.recorder.start();await f.recorder.add({webRid:'123'},true);
  const room=f.recorder.room('123');
  await until(()=>room.progress?.mediaMs===2000);
  const id=room.session;
  t.mock.timers.enable({apis:['setTimeout']});
  try{
    f.controls[0].enqueue(flvTag(9,0,60,{key:true}));
    await room.active;
    assert.equal(room.retryAt-now,1000);
    const firstTimer=room.recoveryTimer;
    f.state.metadata.stream={url:'https://pull-test.douyincdn.com/moved.flv'};
    now+=999;t.mock.timers.tick(1000);
    await f.recorder.polling;
    assert.equal(f.state.streams,1,'never reconnect before the requested delay');
    assert.ok(room.recoveryTimer,'the final millisecond must stay scheduled');
    assert.notEqual(room.recoveryTimer,firstTimer);
    assert.equal(room.recoveryFailures,1);
    now+=1;t.mock.timers.tick(1);
    await f.recorder.polling;
  }finally{t.mock.timers.reset();}
  await until(()=>f.state.streams===2&&room.recording);
  assert.equal(room.session,id);assert.equal(f.store.sources(id).length,2);
  assert.equal(room.recoveryTimer,null);assert.ok(room.metadata.stream.url.endsWith('/moved.flv'));
});

test('manual stop cancels a re-armed early EOF retry even if the clock subsequently advances',async t=>{
  let now=Date.now();
  const f=await fixture(t,{now:()=>now});
  f.recorder.start();await f.recorder.add({webRid:'123'},true);
  const room=f.recorder.room('123');await until(()=>room.progress?.mediaMs===2000);
  t.mock.timers.enable({apis:['setTimeout']});
  try{
    f.controls[0].close();await room.active;
    assert.equal(room.retryAt-now,3000);
    now+=2998;t.mock.timers.tick(3000);
    await f.recorder.polling;assert.ok(room.recoveryTimer);
    await f.recorder.stopRoom('douyin:123');
    assert.equal(room.recoveryTimer,null);
    now+=60000;t.mock.timers.tick(30000);await f.recorder.polling;
    assert.equal(f.state.streams,1);assert.equal(room.active,null);
  }finally{t.mock.timers.reset();}
});
