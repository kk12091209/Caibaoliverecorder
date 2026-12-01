import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {readFileSync} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {BilibiliPlatform} from '../server/bilibili-platform.js';
import {FlvRecorder} from '../server/flv-recorder.js';
import {PlatformCredentials} from '../server/platform-credentials.js';
import {RecordingPolicy} from '../server/recording-policy.js';
import {Store} from '../server/store.js';
import {testProtection} from './credential-fixtures.js';

const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const envelope=(revision,entries,channel='beta')=>{
  const data=Buffer.from(JSON.stringify({schema:1,type:'caibo-recording-policy',channel,revision,entries}));
  return {schema:1,data:data.toString('base64'),signature:sign(null,data,privateKey).toString('base64')};
};
const ban=uid=>({platform:'bilibili',uid});
const json=value=>Response.json(value);

test('升级保留监控和 Cookie，命中后只移除空闲或已结束场次，解除后可重新添加', async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'recorder-policy-test-'));
  let store=new Store(root),credentials,policy;
  t.after(async()=>{await policy?.close();await credentials?.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  const settings=[{roomId:42,name:'空闲',enabled:true,autoRecord:true},{roomId:43,name:'在录',enabled:true,autoRecord:true},{roomId:44,name:'原配置',enabled:false,autoRecord:false}];
  store.setting('bilibili-rooms',settings);
  const options={protection:testProtection()};
  credentials=await new PlatformCredentials(root,{...options,store}).initialize();
  const cookie='SESSDATA=isolated-upgrade-fixture; DedeUserID=777; bili_jct=fixture';
  await credentials.save('bilibili',cookie);
  await credentials.close();store.close();
  store=new Store(root);
  credentials=await new PlatformCredentials(root,{...options,store}).initialize();
  const original=path.join(root,'original-fixture.flv'), exported=path.join(root,'export-fixture.mp4');
  await Promise.all([fs.writeFile(original,'test original'),fs.writeFile(exported,'test export')]);
  const fourHours=4*3600*1000;
  let manifest=envelope(1,[]), now=new Date(2026,10,28,9).getTime();
  const requests=[];
  policy=new RecordingPolicy(store,{channel:()=> 'beta',publicKey,now:()=>now,
    fetcher:async(url,{headers})=>{requests.push({url,headers});return Response.json(manifest,{headers:{etag:'"policy"'}});}});
  await policy.restore();
  policy.start();
  await policy.check();
  assert.equal(requests.length,1);
  assert.equal(credentials.get('bilibili'),cookie);
  assert.deepEqual(store.setting('bilibili-rooms'),settings);
  let rooms=settings.map((room,index)=>({...room,uid:900+index,recording:room.roomId===43,streaming:room.roomId===43,autoRecordForThisSession:room.enabled}));
  const calls=[];
  const recorder=new BilibiliPlatform(store,{policy,bilibiliResolver:{room:async id=>({roomId:Number(id),uid:'900'})}});
  t.after(()=>recorder.close());
  recorder.api=async(route,body,method)=>{
    calls.push([route,method]);
    if(route==='room'&&body){const room={...body,uid:900,recording:false};rooms.push(room);return room;}
    if(route==='room')return rooms;
    if(method==='DELETE'){rooms=rooms.filter(room=>room.roomId!==Number(route.split('/')[1]));return null;}
    if(route.endsWith('/config'))return null;
    if(route.endsWith('/stop'))return null;
    return rooms.find(room=>room.roomId===Number(route.split('/')[1]));
  };
  recorder.online=true;
  await recorder.poll();
  assert.equal(calls.some(([,method])=>method==='DELETE'),false);
  manifest=envelope(2,[ban('900'),ban('901')]);now+=fourHours;
  await policy.check();await recorder.poll();
  assert.equal(requests.at(-1).headers['If-None-Match'],'"policy"');
  assert.deepEqual(recorder.rooms.map(room=>room.roomId),[43,44]);
  assert.equal(recorder.rooms[0].policyPending,true);
  assert.equal(calls.some(([route])=>route==='room/43/stop'),false);
  await assert.rejects(recorder.addRoom({url:'https://live.bilibili.com/42'}),/限制录制/);
  const active=rooms.find(room=>room.roomId===43);
  active.recording=false;active.recordingPolicyContinuation=true;
  await recorder.poll();assert.equal(recorder.rooms[0].policyPending,true);
  active.recordingPolicyContinuation=false;active.streaming=false;
  await recorder.poll();assert.deepEqual(recorder.rooms.map(room=>room.roomId),[44]);
  assert.equal(recorder.rooms[0].recordingEnabled,false);
  assert.equal(await fs.readFile(original,'utf8'),'test original');
  assert.equal(await fs.readFile(exported,'utf8'),'test export');
  assert.equal(credentials.get('bilibili'),cookie);
  manifest=envelope(3,[]);
  now+=fourHours-1;
  await policy.check();
  assert.equal(requests.length,2);
  assert.equal(policy.blocked('bilibili','900'),true);
  now++;
  await policy.check();await recorder.addRoom({url:'https://live.bilibili.com/42'});
  assert.equal(requests.length,3);
  assert.equal(recorder.rooms.find(room=>room.roomId===42)?.uid,900);
});

test('旧版、签名错误、跨通道和离线清单不会覆盖已校验的规则',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'recorder-policy-test-'));
  const store=new Store(root);
  t.after(async()=>{store.close();await fs.rm(root,{recursive:true,force:true});});
  let result=envelope(4,[ban('900')]);
  const policy=new RecordingPolicy(store,{channel:()=> 'beta',publicKey,
    fetcher:async()=>{if(!result)throw Error('offline');return json(result);}});
  await policy.restore();
  await policy.check();
  for(const candidate of [envelope(3,[]),{...envelope(5,[]),signature:'A'.repeat(88)},envelope(5,[],'stable'),null]){
    result=candidate;
    const state=await policy.check({force:true});
    assert.equal(state.revision,4);assert.match(state.error,/暂时无法/);
    assert.equal(policy.blocked('bilibili','900'),true);
    assert.deepEqual(JSON.parse(await fs.readFile(policy.coreFile,'utf8')),['900']);
  }
  const restored=new RecordingPolicy(store,{channel:()=> 'beta',publicKey});
  await restored.restore();
  assert.equal(restored.blocked('bilibili','900'),true);
});

test('切换通道后可直接同步新名单，写到一半的旧清单不能覆盖内存、数据库和录制核心文件',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'policy-channel-write-')), store=new Store(root);
  let channel='stable',stableRevision=1;
  const requests=[];
  const policy=new RecordingPolicy(store,{channel:()=>channel,publicKey,fetcher:async url=>{
    const selected=url.includes('-beta')?'beta':'stable';
    requests.push(selected);
    return json(envelope(selected==='beta'?4:stableRevision,[ban(selected==='beta'?'222':String(stableRevision))],selected));
  }});
  t.after(async()=>{await policy.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  await policy.restore();await policy.check({force:true});
  // Stop precisely between writing the abandoned channel's temporary file
  // and publishing it to the native recorder.
  const entered=Promise.withResolvers(), release=Promise.withResolvers(), writeFile=fs.writeFile.bind(fs);
  t.mock.method(fs,'writeFile',async(file,data,...opts)=>{
    await writeFile(file,data,...opts);
    if(String(file).startsWith(policy.coreFile+'.')&&data==='["2"]'){
      entered.resolve();await release.promise;
    }
  });
  stableRevision=2;
  const old=policy.check({force:true});
  await entered.promise;
  try {
    await policy.changeChannel('beta',()=>{channel='beta';});
    const result=await policy.check({force:true});
    assert.equal(result.channel,'beta');assert.equal(result.revision,4);assert.equal(result.error,'');
    assert.equal(policy.blocked('bilibili','222'),true);
    assert.deepEqual(requests,['stable','stable','beta']);
  } finally {release.resolve();}
  const final=await old;
  assert.equal(final.channel,'beta');
  assert.deepEqual(JSON.parse(await fs.readFile(policy.coreFile)),['222']);
  const oldCache=store.setting(policy.stateKey('stable'));
  assert.equal(policy.cached('stable',oldCache).revision,1);
  assert.equal(policy.cached('beta',store.setting(policy.stateKey('beta'))).revision,4);
});

test('已开始的合法移除始终归属于旧通道，切换期间保留其余监控，手动同步等待新通道',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'policy-channel-removal-')),store=new Store(root);
  let channel='stable';
  const applied=[];
  const policy=new RecordingPolicy(store,{channel:()=>channel,publicKey,fetcher:async url=>{
    const selected=url.includes('-beta')?'beta':'stable';
    return json(envelope(1,selected==='stable'?[ban('1'),ban('2')]:[],selected));
  }});
  t.after(async()=>{await policy.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  await policy.restore();await policy.check({force:true});
  const issued=Promise.withResolvers();
  const removing=policy.removeIfBlocked('bilibili','1','一号',async()=>{
    applied.push(['stop',channel]);await issued.promise;applied.push(['delete',channel]);
  });
  const switching=policy.changeChannel('beta',()=>{channel='beta';});
  const click=policy.check({force:true});
  try{
    assert.equal(await policy.removeIfBlocked('bilibili','2','二号',()=>assert.fail('切换期间移除了第二个主播')),false);
    assert.equal(channel,'stable');
  }finally{issued.resolve();}
  await removing;await switching;
  assert.equal((await click).channel,'beta');
  assert.deepEqual(applied,[['stop','stable'],['delete','stable']]);
});

test('通道本地投影就绪前保留旧设置，手动开启不会改变既有监控',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'policy-switch-manual-')),store=new Store(root);
  let channel='stable';
  const policy=new RecordingPolicy(store,{channel:()=>channel,publicKey,fetcher:async()=>new Response(null,{status:503})});
  t.after(async()=>{await policy.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  const rules=[ban('901'),{platform:'douyin',uid:'901'}];
  store.setting(policy.stateKey('beta'),{envelope:envelope(3,rules)});
  await policy.restore();
  const room={roomId:42,name:'隔离房间',autoRecord:false,enabled:false};
  store.setting('bilibili-rooms',[room]);
  const bili=new BilibiliPlatform(store,{policy}),commands=[];
  bili.api=async(route,body)=>{if(body)commands.push(route);return {...room,uid:'901'};};
  store.setting('douyin-rooms',[{webRid:'42',enabled:false,autoRecord:false}]);
  const flv=new FlvRecorder(store,{platform:'douyin',chat:{}});
  flv.policy=policy;
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),writeFile=fs.writeFile.bind(fs);
  t.mock.method(fs,'writeFile',async(file,data,...options)=>{
    await writeFile(file,data,...options);
    if(String(file).startsWith(policy.coreFile+'.')&&data==='["901"]'){
      entered.resolve();await release.promise;
    }
  });
  let nativeWhenPublished;
  const switching=policy.changeChannel('beta',()=>{nativeWhenPublished=JSON.parse(readFileSync(policy.coreFile));channel='beta';});
  try {
    await entered.promise;
    assert.equal(channel,'stable');assert.deepEqual(JSON.parse(await fs.readFile(policy.coreFile)),[]);
    await Promise.all([bili.startRoom(42),bili.setAuto(42,true),flv.startRoom('42'),flv.setAuto('42',true)]
      .map(action=>assert.rejects(action,/正在切换录制规则/)));
    assert.deepEqual(commands,[]);
    assert.equal(bili.roomState.get(42).enabled,false);assert.equal(flv.room('42').enabled,false);
  } finally {release.resolve();await switching;}
  assert.deepEqual(nativeWhenPublished,['901']);
  assert.deepEqual(JSON.parse(await fs.readFile(policy.coreFile)),['901']);
  await assert.rejects(bili.startRoom(42),/限制录制/);
  // A room restored without its owner may start monitoring; writing still
  // requires the next poll to identify the broadcaster.
  await flv.startRoom('42');
  const legacy=flv.room('42');
  assert.equal(legacy.enabled,true);
  legacy.streaming=true;legacy.metadata={streaming:true,roomId:'42'};flv.started=true;
  flv.maybeRecord(legacy);assert.match(legacy.error,/暂未确认主播账号/);assert.equal(legacy.active,undefined);
  legacy.metadata.ownerId='901';await assert.rejects(flv.setAuto('42',true),/限制录制/);
});

test('版本设置写入失败时恢复原生规则和内存名单',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'policy-switch-storage-')),store=new Store(root);
  const policy=new RecordingPolicy(store,{channel:()=> 'stable',publicKey});
  t.after(async()=>{await policy.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  store.setting(policy.stateKey('stable'),{envelope:envelope(1,[ban('11')],'stable')});
  store.setting(policy.stateKey('beta'),{envelope:envelope(3,[ban('22')])});
  await policy.restore();
  await assert.rejects(policy.changeChannel('beta',()=>{throw Error('模拟设置写入失败');}),/模拟设置写入失败/);
  assert.equal(policy.snapshot().channel,'stable');assert.equal(policy.blocked('bilibili','11'),true);
  assert.deepEqual(JSON.parse(await fs.readFile(policy.coreFile)),['11']);
});
