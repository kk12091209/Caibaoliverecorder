import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {Store} from '../server/store.js';
import {Recorder} from '../server/recorder.js';
import {MultiPlatformRecorder} from '../server/multi-platform-recorder.js';
import {BilibiliRooms} from '../server/bilibili-rooms.js';
import {monitoredAnchorStatus,anchorRecordingControl} from '../src/room-status.js';
import {roomAnchor} from '../server/recorder-platform.js';

async function fixture(t,{automatic=true,streaming=true,available=true}={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bilibili-room-state-'));
  const executable=path.join(root,'fake-core.exe');await fs.writeFile(executable,'not executable; injected core only');
  const configFile=path.join(root,'originals','config.json'),calls=[];
  const state={available,rooms:[{roomId:42,name:'测试主播',title:'测试直播',autoRecord:automatic,autoRecordForThisSession:true,streaming,recording:automatic&&streaming}],spawnSnapshots:[],failConfig:false};
  let store=new Store(root),recorder;
  // ConfigParser.SaveJson omits default values, including Optional<bool>.Value=false.
  const writeConfig=async()=>fs.writeFile(configFile,JSON.stringify({version:3,global:{keep:'untouched'},rooms:state.rooms.map(room=>({RoomId:{HasValue:true,Value:room.roomId},AutoRecord:{HasValue:true,...(room.autoRecord?{Value:true}:{})},custom:'preserved'}))}));
  await fs.mkdir(path.dirname(configFile),{recursive:true});await writeConfig();
  const lifecycle={healthMs:60000,requestMs:1000,startupMs:1000,startupPollMs:1,
    findOwned:async()=>state.available?{pid:999999,port:45001,executable,directory:path.dirname(configFile)}:null,
    isAlive:()=>state.available,availablePort:async()=>45001,stopProcess:async()=>{state.available=false;return true;},
    async fetch(url,options){
      const route=new URL(url).pathname,body=options.body?JSON.parse(options.body):null;
      calls.push({route,body,method:options.method});
      if(!state.available)throw new TypeError('refused',{cause:Object.assign(new Error('refused'),{code:'ECONNREFUSED'})});
      if(state.intercept){const result=await state.intercept(route,body,options);if(result)return result;}
      const match=/^\/api\/room\/(\d+)\/(config|start|stop)$/.exec(route);
      if(match){
        const room=state.rooms.find(room=>room.roomId===Number(match[1])||room.shortId===Number(match[1]));assert.ok(room);
        if(match[2]==='config'&&body?.autoRecord!==undefined){
          if(state.failConfig)return new Response('',{status:500});
          if(!room.autoRecord&&body.autoRecord)room.autoRecordForThisSession=true;
          room.autoRecord=body.autoRecord;await writeConfig();
          if(room.autoRecord&&room.autoRecordForThisSession&&room.streaming)room.recording=true;
        }
        if(match[2]==='start'){room.autoRecordForThisSession=true;room.recording=room.streaming;}
        if(match[2]==='stop'){room.autoRecordForThisSession=false;room.recording=false;}
        return new Response(JSON.stringify(room));
      }
      const deletion=/^\/api\/room\/(\d+)$/.exec(route);
      if(deletion&&options.method==='DELETE'){state.rooms=state.rooms.filter(room=>room.roomId!==Number(deletion[1]));await writeConfig();}
      if(route==='/api/room'&&options.method==='POST'){
        const room={roomId:body.roomId,name:'新房间',title:'',autoRecord:body.autoRecord,autoRecordForThisSession:true,streaming:false,recording:false};state.rooms.push(room);await writeConfig();return new Response(JSON.stringify(room));
      }
      return new Response(JSON.stringify(route==='/api/room'?state.rooms:null));
    },
    spawn(){
      const config=JSON.parse(readFileSync(configFile,'utf8'));state.spawnSnapshots.push(config);
      state.rooms=config.rooms.map(room=>({roomId:room.RoomId.Value,name:'测试主播',title:'测试直播',autoRecord:room.AutoRecord.Value??false,autoRecordForThisSession:true,streaming,recording:(room.AutoRecord.Value??false)&&streaming}));
      state.available=true;const child=new EventEmitter();child.pid=999999;child.unref=()=>{};return child;
    }
  };
  const create=(Constructor=Recorder)=>{recorder=new Constructor(store,{executable,port:0,lifecycle,douyin:{resolver:{room:async()=>{throw Error('no network allowed');}},chat:{setRateLimit(){},close:async()=>{}}}});return recorder;};
  create();
  const f={root,executable,calls,state,configFile,lifecycle,create,get recorder(){return recorder;},get store(){return store;},
    async reopen({coreRestart=true,Constructor=Recorder}={}){await recorder.close();await recorder.starting;store.close();store=new Store(root);if(coreRestart)state.available=false;return create(Constructor);}};
  t.after(async()=>{await recorder.close();await recorder.starting;while(recorder.pollBusy)await new Promise(resolve=>setTimeout(resolve,1));store.close();assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(root).startsWith('bilibili-room-state-'));await fs.rm(root,{recursive:true,force:true});});
  return f;
}

test('B站手动停止持久保存，重开数据库与核心时已停止房间立刻可见且不会录制',async t=>{
  const f=await fixture(t);await f.recorder.start();await f.recorder.stopRoom(42);await f.recorder.poll();
  assert.equal(f.store.setting('bilibili-rooms')[0].enabled,false);
  assert.equal(f.recorder.rooms[0].autoRecord,true);assert.equal(f.state.rooms[0].autoRecord,false);
  f.recorder.rememberExitRooms(await f.recorder.roomsForExit());assert.deepEqual(f.store.setting('recorder-resume-rooms'),[]);
  await f.reopen();assert.equal(f.recorder.rooms.length,1);assert.equal(f.recorder.rooms[0].name,'测试主播');assert.equal(f.recorder.rooms[0].recordingEnabled,false);
  const before=f.calls.length;await f.recorder.start();
  assert.equal(f.state.spawnSnapshots[0].rooms[0].AutoRecord.Value??false,false);
  assert.equal(f.state.rooms[0].recording,false);
  assert.equal(f.calls.slice(before).some(call=>call.route.endsWith('/42/start')),false);
  await f.recorder.startRoom(42);await f.recorder.poll();assert.equal(f.state.rooms[0].recording,true);assert.equal(f.recorder.rooms[0].recordingEnabled,true);
  await f.reopen();await f.recorder.start();assert.equal(f.state.rooms[0].recording,true);
});

test('停止监控后遇到下一次开播、核心重连与旧恢复名单仍不会自行启动',async t=>{
  const f=await fixture(t,{streaming:false});await f.recorder.start();await f.recorder.stopRoom(42);
  f.state.rooms[0].streaming=true;f.state.rooms[0].autoRecordForThisSession=true;await f.recorder.poll();assert.equal(f.state.rooms[0].recording,false);
  f.store.setting('recorder-resume-rooms',[42]);await f.reopen();const before=f.calls.length;await f.recorder.start();
  assert.equal(f.recorder.rooms[0].recordingEnabled,false);assert.equal(f.calls.slice(before).some(call=>call.route.endsWith('/42/start')),false);
});

test('使用真实 B站 DTO 字段，退出只恢复仍启用的房间，退出停止不改用户启停意图',async t=>{
  const f=await fixture(t,{streaming:false});f.state.rooms.push({roomId:43,name:'已停止',autoRecord:true,autoRecordForThisSession:false,streaming:false,recording:false});
  await f.recorder.start();const rooms=await f.recorder.roomsForExit();f.recorder.rememberExitRooms(rooms);
  assert.deepEqual(f.store.setting('recorder-resume-rooms'),[42]);await f.recorder.stopForExit(rooms);
  assert.deepEqual(f.store.setting('bilibili-rooms').map(room=>[room.roomId,room.enabled]),[[42,true],[43,false]]);
  await f.reopen();await f.recorder.start();assert.equal(f.recorder.rooms.find(room=>room.roomId===42).recordingEnabled,true);assert.equal(f.recorder.rooms.find(room=>room.roomId===43).recordingEnabled,false);
});

test('仅监控时快速退出不丢失启用状态，也不恢复用户已停止的房间',async t=>{
  const f=await fixture(t,{streaming:false});f.state.rooms.push({roomId:43,name:'已停止',autoRecord:true,autoRecordForThisSession:false,streaming:false,recording:false});
  await f.recorder.start();assert.equal(await f.recorder.stopIdle(),true);
  assert.deepEqual(f.store.setting('recorder-resume-rooms'),[42]);
  assert.deepEqual(f.store.setting('bilibili-rooms').map(room=>[room.roomId,room.enabled]),[[42,true],[43,false]]);
  await f.reopen();await f.recorder.start();
  assert.equal(f.state.rooms.find(room=>room.roomId===42).autoRecord,true);
  assert.equal(f.state.rooms.find(room=>room.roomId===43).autoRecord,false);
  assert.equal(f.calls.filter(call=>call.route.endsWith('/43/start')).length,0);
});

test('停止配置请求失败仍保存意图，下次启动核心前关闭自动录制且保留其他配置',async t=>{
  const f=await fixture(t);await f.recorder.start();f.state.failConfig=true;
  await assert.rejects(f.recorder.stopRoom(42),/500/);assert.equal(f.store.setting('bilibili-rooms')[0].enabled,false);
  f.state.failConfig=false;await f.reopen();await f.recorder.start();
  const guarded=f.state.spawnSnapshots[0];assert.equal(guarded.rooms[0].AutoRecord.Value,false);assert.equal(guarded.rooms[0].custom,'preserved');assert.deepEqual(guarded.global,{keep:'untouched'});
  assert.equal(f.state.rooms[0].recording,false);assert.equal((await fs.readdir(path.dirname(f.configFile))).some(name=>name.startsWith('.config-start-')),false);
});

test('开始监控失败须等核心确认，配置按房间退避重试，开播后能继续录制',async t=>{
  const f=await fixture(t,{streaming:false});
  let now=0;f.recorder.lifecycle.now=()=>now;
  await f.recorder.start();await f.recorder.stopRoom(42);
  const enabledWrites=()=>f.calls.filter(call=>call.body?.autoRecord===true).length;
  const anchor=()=>roomAnchor(f.recorder.rooms[0],'bilibili:42');
  f.state.failConfig=true;
  await assert.rejects(f.recorder.startRoom(42,{enableAuto:true}),/500/);
  await f.recorder.poll();
  assert.equal(f.recorder.online,true);
  assert.equal(anchorRecordingControl(anchor()).action,'stop');
  assert.equal(monitoredAnchorStatus(anchor()).label,'监控待确认');
  assert.equal(f.recorder.rooms[0].autoRecordForThisSession,false);
  assert.equal(enabledWrites(),2);
  now=1999;await f.recorder.poll();assert.equal(enabledWrites(),2);
  now=2000;await f.recorder.poll();assert.equal(enabledWrites(),3);
  f.state.rooms[0].streaming=true;f.state.failConfig=false;
  now=5999;await f.recorder.poll();assert.equal(enabledWrites(),3);
  assert.equal(monitoredAnchorStatus(anchor()).label,'监控待确认');
  now=6000;await f.recorder.poll();assert.equal(enabledWrites(),4);
  assert.equal(f.state.rooms[0].recording,true);assert.equal(f.recorder.rooms[0].recordingHealth,null);
  now=60000;await f.recorder.poll();assert.equal(enabledWrites(),4);
});

test('重启时单个房间未确认不会阻断其他房间，开启意图仍可恢复',async t=>{
  const f=await fixture(t,{streaming:false});
  f.state.rooms.push({...f.state.rooms[0],roomId:43});
  await f.recorder.start();await f.recorder.stopRoom(42);
  f.state.failConfig=true;await assert.rejects(f.recorder.startRoom(42),/500/);
  await f.reopen({coreRestart:false});
  let now=0;f.recorder.lifecycle.now=()=>now;
  assert.equal(await f.recorder.start(),true);
  assert.equal(f.recorder.rooms[0].recordingHealth.state,'confirming');
  assert.equal(f.recorder.rooms[1].recordingEnabled,true);
  assert.equal(f.recorder.rooms[1].recordingHealth,undefined);
  f.state.failConfig=false;now=2000;await f.recorder.poll();
  assert.equal(f.state.rooms[0].autoRecord,true);
  assert.equal(f.recorder.rooms[0].recordingHealth,null);
});

test('收到 HTTP 成功但配置或本场许可未落地时不能显示已监控，补查后只修复未生效的开关',async t=>{
  const f=await fixture(t,{streaming:false});await f.recorder.start();await f.recorder.stopRoom(42);
  let now=0;f.recorder.lifecycle.now=()=>now;
  f.state.intercept=async(route,body)=>{
    if(route.endsWith('/start')||body?.autoRecord===true)return Response.json(f.state.rooms[0]);
  };
  await f.recorder.setAuto(42,true);await f.recorder.poll();
  assert.equal(f.recorder.rooms[0].recordingHealth.state,'confirming');
  const before=f.calls.length;
  f.state.rooms[0].autoRecord=true;f.state.intercept=null;
  now=2000;await f.recorder.poll();
  assert.equal(f.state.rooms[0].autoRecordForThisSession,true);
  assert.equal(f.recorder.rooms[0].recordingHealth,null);
  assert.deepEqual(f.calls.slice(before).filter(call=>call.method==='POST').map(c=>c.route),['/api/room/42/start']);
});

test('未确认的监控请求在用户停止后取消，短号更新不能令旧操作复活',async t=>{
  const f=await fixture(t,{streaming:false});await f.recorder.start();await f.recorder.stopRoom(42);
  f.state.failConfig=true;await assert.rejects(f.recorder.startRoom(42),/500/);
  Object.assign(f.state.rooms[0],{roomId:420000,shortId:42});
  await f.recorder.poll();assert.equal(f.recorder.rooms[0].recordingHealth.state,'confirming');
  f.state.failConfig=false;await f.recorder.stopRoom(42);
  const before=f.calls.length;f.state.rooms[0].streaming=true;
  f.recorder.lifecycle.now=()=>Date.now()+100000;await f.recorder.poll();
  assert.equal(f.recorder.rooms[0].recordingEnabled,false);assert.equal(f.recorder.rooms[0].recordingHealth,null);
  assert.equal(f.calls.slice(before).some(call=>call.body?.autoRecord||call.route.endsWith('/start')),false);
});

test('未确认的自动监控不越过策略切换、身份限制或磁盘停录',async t=>{
  const f=await fixture(t,{streaming:false});await f.recorder.start();await f.recorder.stopRoom(42);
  f.state.failConfig=true;await assert.rejects(f.recorder.startRoom(42),/500/);
  f.state.failConfig=false;const before=f.calls.length;
  const policy={switching:true,hasRules:()=>false,blocked:()=>false,assertAllowed(){throw Error('未确认身份');}};
  f.recorder.policy=policy;
  await f.recorder.poll();policy.switching=false;await f.recorder.poll();
  assert.equal(f.recorder.rooms[0].recordingHealth.state,'confirming');
  f.recorder.policy=null;f.state.rooms[0].recordingStopReason='disk_full';
  f.recorder.lifecycle.now=()=>Date.now()+100000;await f.recorder.poll();
  assert.equal(f.recorder.rooms[0].storageFullStopped,true);assert.equal(f.recorder.rooms[0].recordingHealth,null);
  assert.equal(f.calls.slice(before).some(call=>call.body?.autoRecord||call.route.endsWith('/start')),false);
});

test('同一房间开始与停止串行，后发的停止不会被较早的异步开始覆盖',async t=>{
  const f=await fixture(t);await f.recorder.start();await f.recorder.stopRoom(42);
  let entered,release;const startEntered=new Promise(resolve=>{entered=resolve;}),waiting=new Promise(resolve=>{release=resolve;});
  f.state.intercept=async(route,body)=>{if(route.endsWith('/42/config')&&body?.autoRecord){entered();await waiting;}};
  const start=f.recorder.startRoom(42);await startEntered;const stop=f.recorder.stopRoom(42);release();await Promise.all([start,stop]);await f.recorder.poll();
  assert.equal(f.state.rooms[0].recording,false);assert.equal(f.store.setting('bilibili-rooms')[0].enabled,false);
});

test('B站和抖音启停记录隔离；移除 B站监控后重开不显示旧房间',async t=>{
  const f=await fixture(t,{streaming:false});await f.recorder.start();await f.recorder.stopRoom(42);
  f.store.setting('douyin-rooms',[{webRid:'123',name:'抖音测试',autoRecord:true,enabled:false}]);
  await f.reopen({coreRestart:false,Constructor:MultiPlatformRecorder});assert.equal(f.recorder.rooms.length,2);assert.equal(f.recorder.rooms.find(room=>room.platform==='douyin').recordingEnabled,false);
  await f.recorder.start();await f.recorder.action('42','remove',{confirmed:true});
  assert.deepEqual(f.store.setting('bilibili-rooms'),[]);assert.equal(f.store.setting('douyin-rooms')[0].enabled,false);
  await f.reopen({coreRestart:false,Constructor:MultiPlatformRecorder});assert.deepEqual(f.recorder.rooms.map(room=>room.roomId),['douyin:123']);
});

test('关闭自动录制和手动开始继续分开，手动停止两种状态都能跨重启保留',async t=>{
  const f=await fixture(t,{streaming:false});await f.recorder.start();await f.recorder.setAuto(42,false);await f.recorder.poll();
  assert.equal(f.recorder.rooms[0].autoRecord,false);assert.equal(f.recorder.rooms[0].recordingEnabled,false);
  f.state.rooms[0].streaming=true;await f.recorder.startRoom(42);await f.recorder.poll();assert.equal(f.state.rooms[0].recording,true);assert.equal(f.recorder.rooms[0].autoRecord,false);
  await f.recorder.stopRoom(42);await f.reopen();await f.recorder.start();assert.equal(f.state.rooms[0].recording,false);assert.equal(f.recorder.rooms[0].autoRecord,false);
});

test('核心将短号换成正式房间号时保留停止状态与自动录制偏好',async t=>{
  const f=await fixture(t);await f.recorder.start();await f.recorder.stopRoom(42);
  Object.assign(f.state.rooms[0],{roomId:420000,shortId:42});await f.recorder.poll();
  assert.equal(f.recorder.rooms[0].recordingEnabled,false);assert.equal(f.recorder.rooms[0].autoRecord,true);
  assert.equal(f.store.setting('bilibili-rooms').length,1);assert.equal(f.store.setting('bilibili-rooms')[0].roomId,420000);
  await f.recorder.startRoom(42);await f.recorder.poll();assert.equal(f.state.rooms[0].recording,true);
  await f.recorder.stopRoom(420000);await f.reopen();await f.recorder.start();assert.equal(f.state.rooms[0].recording,false);assert.equal(f.recorder.rooms[0].autoRecord,true);
});

test('使用短号重新添加已有的正式房间时不会丢失监控记录',async t=>{
  const f=await fixture(t,{streaming:false});Object.assign(f.state.rooms[0],{roomId:420000,shortId:42});await f.recorder.start();await f.recorder.stopRoom(420000);
  f.state.intercept=async(route,body,options)=>route==='/api/room'&&options.method==='POST'?new Response(JSON.stringify(f.state.rooms[0])):null;
  await f.recorder.addRoom({url:'42',autoRecord:true});assert.equal(f.store.setting('bilibili-rooms').length,1);assert.equal(f.recorder.rooms[0].recordingEnabled,true);
});

test('损坏录制配置先备份再恢复；保留录像与已停止的监控，重启不重复隔离',async t=>{
  const f=await fixture(t);await f.recorder.start();await f.recorder.stopRoom(42);await f.reopen();
  const original=Buffer.from('{"version":3,"rooms":['),video=path.join(f.root,'originals','retained.flv');
  await fs.writeFile(f.configFile,original);await fs.writeFile(video,'synthetic original');
  assert.equal(await f.recorder.start(),true);assert.equal(f.recorder.online,true);
  assert.equal(f.state.spawnSnapshots[0].rooms[0].AutoRecord.Value,false);assert.equal(f.state.rooms[0].recording,false);
  assert.equal(f.recorder.rooms[0].recordingEnabled,false);assert.equal(f.store.recovery.coreConfigRecovered,true);
  const recovery=path.join(f.root,'recovery'),backups=await fs.readdir(recovery);
  assert.equal(backups.length,1);assert.deepEqual(await fs.readFile(path.join(recovery,backups[0])),original);
  if(process.platform!=='win32')assert.equal((await fs.stat(path.join(recovery,backups[0]))).mode&0o777,0o600);
  assert.equal(await fs.readFile(video,'utf8'),'synthetic original');
  await f.reopen();assert.equal(await f.recorder.start(),true);assert.deepEqual(await fs.readdir(recovery),backups);
});

test('核心省略 false 默认值的合法配置跨多次重启保持原样，不误报损坏或丢失设置',async t=>{
  const f=await fixture(t);await f.recorder.start();await f.recorder.stopRoom(42);
  const original=await fs.readFile(f.configFile,'utf8');
  assert.deepEqual(JSON.parse(original).rooms[0].AutoRecord,{HasValue:true});
  for(let attempt=0;attempt<3;attempt++){
    await f.reopen();assert.equal(await f.recorder.start(),true);
    assert.equal(f.store.recovery?.coreConfigRecovered,undefined);
    assert.deepEqual(f.state.spawnSnapshots.at(-1),JSON.parse(original));
    assert.equal(await fs.readFile(f.configFile,'utf8'),original);
    assert.equal(f.recorder.rooms[0].recordingEnabled,false);
    assert.equal(f.state.rooms[0].recording,false);
    await assert.rejects(fs.stat(path.join(f.root,'recovery')),{code:'ENOENT'});
  }
});

for(const [name,config] of [
  ['global 为 null',{version:3,global:null,rooms:[]}],
  ['rooms 为 null',{version:3,global:{},rooms:null}],
  ['rooms 中含空项',{version:3,global:{},rooms:[null]}],
  ['global 为标量',{version:3,global:42,rooms:[]}]
])test(`结构损坏恢复：${name}；备份一次并保留启停意图`,async t=>{
  const f=await fixture(t);await f.recorder.start();await f.recorder.stopRoom(42);await f.reopen();
  const original=JSON.stringify(config),events=[];
  f.store.diagnostics={record:(...event)=>events.push(event),attach(){}};
  await fs.writeFile(f.configFile,original);
  assert.equal(await f.recorder.start(),true);
  const recovery=path.join(f.root,'recovery'),backups=await fs.readdir(recovery);
  assert.equal(backups.length,1);assert.equal(await fs.readFile(path.join(recovery,backups[0]),'utf8'),original);
  assert.equal(f.recorder.rooms[0].recordingEnabled,false);assert.equal(f.state.rooms[0].recording,false);
  assert.ok(events.some(([kind,message])=>kind==='数据恢复'&&message.includes('结构异常')));
  for(let attempt=0;attempt<2;attempt++){
    await f.reopen();assert.equal(await f.recorder.start(),true);
    assert.deepEqual(await fs.readdir(recovery),backups);assert.equal(f.store.recovery?.coreConfigRecovered,undefined);
    assert.equal(f.state.rooms[0].recording,false);
  }
});

test('核心允许省略默认容器，带 BOM 与自定义字段的合法配置不重写',async t=>{
  const f=await fixture(t);
  for(const config of [{version:3},{version:3,rooms:[]},{version:3,global:{Custom:'kept'}}]){
    const original='\uFEFF'+JSON.stringify(config);await fs.writeFile(f.configFile,original);
    await new BilibiliRooms(f.store).prepareLaunch(path.dirname(f.configFile),()=>{});
    assert.equal(await fs.readFile(f.configFile,'utf8'),original);
    await assert.rejects(fs.stat(path.join(f.root,'recovery')),{code:'ENOENT'});
  }
});

test('恢复替换失败时保留损坏原件与备份，清除暂存文件；下次可恢复',async t=>{
  const f=await fixture(t),original=JSON.stringify({version:3,global:null,rooms:[]});
  await fs.writeFile(f.configFile,original);let checks=0;
  await assert.rejects(new BilibiliRooms(f.store).prepareLaunch(path.dirname(f.configFile),()=>{
    if(++checks===3)throw new Error('simulated shutdown before replacement');
  }),/simulated shutdown/);
  assert.equal(await fs.readFile(f.configFile,'utf8'),original);
  const recovery=path.join(f.root,'recovery'),backups=await fs.readdir(recovery);
  assert.equal(backups.length,1);assert.equal(await fs.readFile(path.join(recovery,backups[0]),'utf8'),original);
  assert.equal((await fs.readdir(path.dirname(f.configFile))).some(name=>name.startsWith('.config-start-')),false);
  await new BilibiliRooms(f.store).prepareLaunch(path.dirname(f.configFile),()=>{});
  assert.notEqual(JSON.parse(await fs.readFile(f.configFile,'utf8')).global,null);
});

test('异常配置结构不会卡住；恢复后自动监控和手动录制按保存的开关分别恢复',async t=>{
  const invalidBoolean=value=>JSON.stringify({version:3,rooms:[{RoomId:{HasValue:true,Value:42},AutoRecord:{HasValue:true,Value:value}}]});
  for(const [raw,automatic] of [[JSON.stringify({version:3,rooms:[null]}),true],[JSON.stringify({version:3,global:[],rooms:[]}),false],[invalidBoolean('false'),true],[invalidBoolean(null),false]]) {
    const f=await fixture(t,{automatic});await f.recorder.start();if(!automatic)await f.recorder.startRoom(42);
    await f.reopen();await fs.writeFile(f.configFile,raw);
    assert.equal(await f.recorder.start(),true);assert.equal(f.state.rooms[0].recording,true);
    assert.equal(f.state.spawnSnapshots[0].rooms[0].AutoRecord.Value,false);
    assert.equal(f.recorder.rooms[0].autoRecord,automatic);assert.equal(f.recorder.rooms[0].recordingEnabled,true);
  }
});

test('核心仍在运行时不改写损坏配置，不启动第二个写入者',async t=>{
  const f=await fixture(t);await fs.writeFile(f.configFile,'synthetic malformed config');
  assert.equal(await f.recorder.start(),true);assert.equal(f.state.spawnSnapshots.length,0);
  assert.equal(await fs.readFile(f.configFile,'utf8'),'synthetic malformed config');
  await assert.rejects(fs.stat(path.join(f.root,'recovery')),{code:'ENOENT'});
});

test('配置路径或恢复目录异常时保留原文件，不绕过保护重置',async t=>{
  const f=await fixture(t,{available:false});const target=path.join(f.root,'external-config.json');
  await fs.writeFile(target,'synthetic malformed config');await fs.rm(f.configFile);
  if(process.platform==='win32')await fs.mkdir(f.configFile);else await fs.symlink(target,f.configFile);
  assert.equal(await f.recorder.start(),false);assert.equal(f.state.spawnSnapshots.length,0);assert.equal(await fs.readFile(target,'utf8'),'synthetic malformed config');
  await fs.rm(f.configFile,{recursive:true});await fs.writeFile(f.configFile,'synthetic malformed config');
  await fs.writeFile(path.join(f.root,'recovery'),'not a directory');f.recorder.retryAt=0;
  assert.equal(await f.recorder.start(),false);assert.equal(await fs.readFile(f.configFile,'utf8'),'synthetic malformed config');
  assert.equal(f.state.spawnSnapshots.length,0);
});

test('录制配置丢失时按已保存的房间重建，不丢失已停止的监控列表',async t=>{
  const f=await fixture(t);await f.recorder.start();await f.recorder.stopRoom(42);await f.reopen();await fs.rm(f.configFile);
  assert.equal(await f.recorder.start(),true);assert.equal(f.recorder.rooms.length,1);
  assert.equal(f.recorder.rooms[0].recordingEnabled,false);assert.equal(f.state.rooms[0].recording,false);
  assert.equal(f.store.setting('bilibili-rooms')[0].roomId,42);
});
