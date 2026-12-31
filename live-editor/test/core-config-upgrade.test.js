import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { BilibiliRooms } from '../server/bilibili-rooms.js';
import { Store } from '../server/store.js';

const opt = Value => ({HasValue:true,Value});
const template = '录制/{roomid}-{date}-{title}.flv';
const legacy = version => version === 1 ? {
  version, data:JSON.stringify({record_filename_format:template, cookie:'private-marker',
    roomlist:[{id:42,enabled:true},{id:43,enabled:false},{id:44,enabled:true}]}),
} : {
  version, global:{RecordFilenameFormat:opt(template), Cookie:opt('private-marker'),
    WebHookUrls:opt('https://test.invalid/private-marker'),TimingStreamRetry:opt(55)},
  rooms:[{RoomId:opt(42), AutoRecord:opt(true)}, {RoomId:opt(43),AutoRecord:{HasValue:true}},
    {RoomId:opt(44),AutoRecord:opt(true)}],
};
const converted = () => ({
  version:3, global:{},rooms:[{RoomId:opt(42),AutoRecord:opt(true)},
    {RoomId:opt(43),AutoRecord:{HasValue:true}}, {RoomId:opt(44),AutoRecord:opt(true)}],
});

async function fixture(t, config=legacy(2)) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'core-migration-'));
  const directory=path.join(root,'originals'), file=path.join(directory,'config.json');
  await fs.mkdir(directory);
  const raw=Buffer.from('\uFEFF'+JSON.stringify(config));
  await fs.writeFile(file,raw);
  const store=new Store(root);
  const logs=[];
  store.diagnostics={record:(...args)=>logs.push(args)};
  store.setting('bilibili-rooms',[
    {roomId:42,enabled:false,autoRecord:true},
    {roomId:45,enabled:true,autoRecord:false},
  ]);
  const state=new BilibiliRooms(store);
  t.after(async()=>{store.close();await fs.rm(root,{force:true,recursive:true});});
  return {
    root, file, raw, directory, store, logs, state,
    prepare:(convert=converted,check=()=>{}) => state.prepareLaunch(directory,check,
      {convert,executable:process.env.RECORDER_PATH}),
    backups:async()=>fs.readdir(path.join(root,'recovery')).catch(e=>{
      if (e.code!=='ENOENT') throw e;
      return [];
    }),
  };
}

async function verifyBackup(f){
  const backups=await f.backups();
  const expected='recorder-config-'+createHash('sha256').update(f.raw).digest('hex')+'.json';
  assert.deepEqual(backups,[expected]);
  const file=path.join(f.root,'recovery',expected);
  assert.deepEqual(await fs.readFile(file),f.raw);
  if(process.platform!=='win32')assert.equal((await fs.stat(file)).mode&0o777,0o600);
  assert.ok(!JSON.stringify(f.logs).includes('private-marker'));
  return file;
}

for (const version of [1,2]) {
  test('v'+version+' conversion verifies room intents and preserves missing local monitors before launch',async t=>{
    const f=await fixture(t,legacy(version));
    const intent=f.store.setting('bilibili-rooms');
    await f.prepare(async bytes=>{
      await verifyBackup(f);
      assert.deepEqual(bytes,f.raw);
      return converted();
    });
    const upgraded=await fs.readFile(f.file);
    const config=JSON.parse(upgraded);
    assert.equal(config.version,3);
    assert.deepEqual(config.rooms.map(r=>[r.RoomId.Value,!!r.AutoRecord?.Value]),
      [[42,false],[43,false],[44,true],[45,false]]);
    assert.deepEqual(f.store.setting('bilibili-rooms'),intent);
    assert.ok(!upgraded.includes('private-marker'));
    await f.prepare(()=>assert.fail('v3 must not invoke conversion again'));
    assert.deepEqual(await fs.readFile(f.file),upgraded);
    await verifyBackup(f);
  });

  test('in-process migration converts v'+version+' without the old executable and removes obsolete credentials',
    async t=>{
      const f=await fixture(t,legacy(version));
      await f.state.prepareLaunch(f.directory,()=>{},{executable:path.join(f.root,'absent')});
      const converted=await fs.readFile(f.file,'utf8');
      const config=JSON.parse(converted);
      assert.equal(config.version,3);
      assert.deepEqual(config.rooms.map(r=>[r.RoomId.Value,!!r.AutoRecord?.Value]),
        [[42,false],[43,false],[44,true],[45,false]]);
      assert.match(config.global.FileNameRecordTemplate.Value,/录制.*roomId.*yyyyMMdd.*title/);
      if(version===2)assert.equal(config.global.TimingStreamRetry.Value,55);
      assert.doesNotMatch(converted,/Cookie|WebHookUrls|private-marker/);
      await verifyBackup(f);
    });
}

test('case variants in historical data retain explicit automatic recording flags',async t=>{
  for (const config of [
    {version:1,Data:JSON.stringify({RoomList:[{ID:111,Enabled:true}]})},
    {version:2,Rooms:[{roomId:{hasValue:true,value:111},autoRecord:{hasValue:true,value:true}}]},
  ]) {
    const f=await fixture(t,config);
    await f.state.prepareLaunch(f.directory,()=>{});
    const migrated=JSON.parse(await fs.readFile(f.file));
    assert.deepEqual(migrated.rooms[0],{RoomId:opt(111),AutoRecord:opt(true)});
    await verifyBackup(f);
  }
});

test('ambiguous, non-UTF8 or ill-typed configuration never silently changes a recording decision',async t=>{
  const f=await fixture(t);
  for (const input of [
    '{"version":2,"ver\\u0073ion":3,"rooms":[]}',
    '{"version":2,"rooms":[{"RoomId":{"Value":1,"HasValue":true},"AutoRecord":{"Value":false,"Value":true}}]}',
    JSON.stringify({version:1,data:'{"roomlist":[{"id":20,"enabled":false,"enabled":true}]}'}),
    JSON.stringify({version:1,data:'{"roomlist":[{"id":20},{"id":20,"enabled":true}]}'}),
    JSON.stringify({version:2,global:{TimingStreamRetry:opt(-1)}}),
    JSON.stringify({version:2,global:{RecordDanmaku:opt('false')}}),
    Buffer.from([0xff,0,1]),
  ]) {
    const bytes=Buffer.from(input);
    await fs.writeFile(f.file,bytes);
    await assert.rejects(f.state.prepareLaunch(f.directory,()=>{}),/保留/);
    assert.deepEqual(await fs.readFile(f.file),bytes);
  }
});

test('V1 defaults and V2 option presence match the historical mapper without executing it',async t=>{
  const format='{date}/{time}.{ms}-{random}-{name}-{roomid}-{title}-{parea}-{area}-{unknown}';
  const v1=await fixture(t,{version:1,data:JSON.stringify({record_filename_format:format,
    timing_stream_retry:6000,record_danmaku_flush_interval:20,cutting_number:10,
    record_danmaku_sc:true,cutting_mode:'BySize',timing_check_interval:0,roomlist:[{id:8}]})});
  await v1.state.prepareLaunch(v1.directory,()=>{});
  const first=JSON.parse(await fs.readFile(v1.file));
  assert.deepEqual(first.global,{RecordDanmakuSuperChat:opt(true),CuttingMode:opt(2),
    TimingCheckInterval:{HasValue:true},FileNameRecordTemplate:opt('{{ "now" | format_date: "yyyyMMdd" }}/{{ "now" | format_date: "HHmmss" }}.{{ "now" | format_date: "fff" }}-{% random 3 %}-{{ name }}-{{ roomId }}-{{ title }}-{{ areaParent }}-{{ areaChild }}-{unknown}')});
  assert.deepEqual(first.rooms[0],{RoomId:opt(8),AutoRecord:{HasValue:true}});
  const v2=await fixture(t,{version:2,global:{Cookie:opt('private-marker'),WebHookUrlsV2:opt('private-marker'),
    UserScript:opt('private-marker'),TimingStreamRetry:opt(0),RecordMode:opt('RawData'),
    RecordDanmaku:{HasValue:false,Value:true},RecordDanmakuGift:opt(false),RecordingQuality:opt('400,250')},
    rooms:[{RoomId:opt(9),RecordMode:opt(1),AutoRecord:{HasValue:false,Value:true},
      RecordingQuality:{HasValue:true},CuttingNumber:opt(30),Cookie:opt('private-marker')}]});
  await v2.state.prepareLaunch(v2.directory,()=>{});
  const second=JSON.parse(await fs.readFile(v2.file));
  assert.deepEqual(second.global,{TimingStreamRetry:{HasValue:true},RecordMode:opt(1),
    RecordDanmakuGift:{HasValue:true},RecordingQuality:opt('400,250')});
  assert.deepEqual(second.rooms[0],{RoomId:opt(9),RecordMode:opt(1),RecordingQuality:{HasValue:true},CuttingNumber:opt(30)});
  await verifyBackup(v2);
});

test('cancellation after staging does not replace the original or duplicate its backup on retry',async t=>{
  const f=await fixture(t);
  let calls=0;
  await assert.rejects(f.prepare(converted,()=>{if(++calls===4)throw Error('cancelled');}),/cancelled/);
  assert.equal(calls,4);
  assert.deepEqual(await fs.readFile(f.file),f.raw);
  assert.deepEqual(await fs.readdir(f.directory),['config.json']);
  const backup=await verifyBackup(f);
  await f.prepare();
  assert.equal(await verifyBackup(f),backup);
});

test('a concurrent edit wins over a pre-launch conversion',async t=>{
  const f=await fixture(t);
  const newText='{"version":3,"global":{"Preset":"retained"}}';
  await assert.rejects(f.prepare(async()=>{await fs.writeFile(f.file,newText);return converted();}),/保留最新/);
  assert.equal(await fs.readFile(f.file,'utf8'),newText);
  await verifyBackup(f);
  assert.deepEqual(await fs.readdir(f.directory),['config.json']);
});

test('a failed replacement preserves both the old file and the backup, then retries safely',async t=>{
  const f=await fixture(t);
  const rename=fs.rename.bind(fs);
  const hook=t.mock.method(fs,'rename',async (from,to)=>{
    if (to===f.file) throw Object.assign(Error('disk full'),{code:'ENOSPC'});
    return rename(from,to);
  });
  await assert.rejects(f.prepare(),{code:'ENOSPC'});
  hook.mock.restore();
  await verifyBackup(f);
  assert.deepEqual(await fs.readFile(f.file),f.raw);
  assert.deepEqual(await fs.readdir(f.directory),['config.json']);
  await f.prepare();
  await verifyBackup(f);
});

test('a wrong room, lost explicit stop, unsafe output or failed conversion never commits',async t=>{
  const f=await fixture(t);
  for (const convert of [
    ()=>({...converted(),rooms:[]}),
    ()=>{const c=converted();c.rooms[0].RoomId.Value++;return c;},
    ()=>{const c=converted();c.rooms[1].AutoRecord=opt(true);return c;},
    ()=>({...converted(),global:{Cookie:opt('private-marker')}}),
    ()=>{throw Error('unavailable');},
  ]) await assert.rejects(f.prepare(convert));
  assert.deepEqual(await fs.readFile(f.file),f.raw);
  await verifyBackup(f);
});

test('future or unrecognized version, malformed legacy rooms and duplicate backup damage preserve source',async t=>{
  for(const config of [{version:4,rooms:[]},{version:'3'},{version:1,data:'?'},{version:2,rooms:[{}]},
    {version:2,rooms:[{RoomId:opt(42),AutoRecord:opt('false')}]}]){
    const f=await fixture(t,config);
    await assert.rejects(f.prepare(()=>assert.fail('unverified input reached converter')),/保留/);
    assert.deepEqual(await fs.readFile(f.file),f.raw);
  }
  const f=await fixture(t);
  await assert.rejects(f.prepare(()=>{throw Error('interrupted');}));
  const saved=await verifyBackup(f);
  await fs.writeFile(saved,'corrupt');
  await assert.rejects(f.prepare(),/备份核验/);
  assert.deepEqual(await fs.readFile(f.file),f.raw);
  assert.equal(await fs.readFile(saved,'utf8'),'corrupt');
});

test('editor replacement reuses the single owned core and the previous editor can open a converted V3 file',
  {skip:process.env.CAIBO_CORE_SMOKE!=='1',timeout:90000}, async t=>{
    const {pathToFileURL}=await import('node:url');
    const {alive}=await import('../server/service-runtime.js');
    const {findOwnedCore,stopOwnedCore}=await import('../server/local-endpoint.js');
    const current=new URL('../',import.meta.url);
    const previous=process.env.CAIBO_PREVIOUS_EDITOR ?
      pathToFileURL(path.resolve(process.env.CAIBO_PREVIOUS_EDITOR)+path.sep) : current;
    const executable=process.env.RECORDER_PATH;
    const oldCore=process.env.CAIBO_PREVIOUS_RECORDER || executable;
    const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-core-compat-'));
    const directory=path.join(root,'originals'), file=path.join(directory,'config.json');
    let store, engine;
    const owned=new Map();
    async function disconnect(){
      if(!engine)return;
      engine.close();
      await engine.starting;
      while(engine.pollBusy) await new Promise(resolve=>setTimeout(resolve,10));
      store.close();
      store=null;engine=null;
    }
    async function connect(base, binary){
      const {Store}=await import(new URL('server/store.js',base));
      const {BilibiliPlatform}=await import(new URL('server/bilibili-platform.js',base));
      store=new Store(root);
      engine=new BilibiliPlatform(store,{executable:binary,port:0,editorPort:17860});
      const started=await engine.start();
      if (engine.ownedEndpoint) owned.set(engine.ownedEndpoint.pid,engine.ownedEndpoint);
      assert.equal(started,true,engine.error);
      assert.deepEqual(await engine.api('room'),[]);
      return engine.ownedEndpoint.pid;
    }
    async function quit(pid){
      await engine.stopForExit(await engine.roomsForExit());
      await disconnect();
      assert.equal(alive(pid),false);
      owned.delete(pid);
    }
    t.after(async()=>{
      if (engine?.ownedEndpoint) owned.set(engine.ownedEndpoint.pid,engine.ownedEndpoint);
      await disconnect();
      for(const endpoint of owned.values())if(alive(endpoint.pid))assert.ok(await stopOwnedCore(endpoint));
      await fs.rm(root,{recursive:true,force:true});
    });

    const first=await connect(previous,oldCore);
    store.setting('recorder-endpoint',null); // missing runtime receipt, same verified writer
    await disconnect();
    assert.ok(alive(first));
    const anotherInstall=path.join(root,'other',path.basename(oldCore));
    await assert.rejects(findOwnedCore({executable:anotherInstall,directory}),{code:'RECORDER_OWNERSHIP_UNCERTAIN'});
    const adopted=await connect(current,oldCore);
    assert.equal(adopted,first);
    assert.equal(engine.process,null);
    assert.equal((await findOwnedCore({executable:oldCore,directory})).pid,first);
    const endpoint=owned.get(first);
    assert.equal(await stopOwnedCore({...endpoint,port:endpoint.port===45123?45124:45123}),false);
    assert.ok(alive(first));
    await quit(first);

    const legacy=JSON.stringify({version:2,global:{RecordFilenameFormat:opt(template)},rooms:[]});
    await fs.writeFile(file,legacy);
    const converted=await connect(current,executable);
    assert.equal(JSON.parse(await fs.readFile(file)).version,3);
    await quit(converted);
    const backups=async()=>fs.readdir(path.join(root,'recovery'));
    const saved=await backups();
    assert.equal(saved.length,1);
    assert.equal(await fs.readFile(path.join(root,'recovery',saved[0]),'utf8'),legacy);
    const rolledBack=await connect(previous,oldCore);
    await quit(rolledBack);
    assert.deepEqual(await backups(),saved);
    t.diagnostic(previous===current ? 'Current host lifecycle fixture' : 'Previous editor and owned core reopened');
  });
