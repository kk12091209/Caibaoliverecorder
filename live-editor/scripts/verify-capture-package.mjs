// Run this script with the unpacked application's Node, from outside the app.
// No user profile, network recording, or test-only server endpoint is needed.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,realpath,rm,writeFile,mkdir,lstat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';

const components=await realpath(resolve(process.argv[2]));
const packaged=name=>pathToFileURL(join(components,'live-editor/server',name+'.js')).href;
const binary=name=>name+(process.platform==='win32'?'.exe':'');
const runtime=join(components,'runtime');
const node=join(runtime,'node',binary('node'));
assert.equal(await realpath(process.execPath),await realpath(node),'must use packaged Node');
const metadata=JSON.parse(await readFile(join(components,'live-editor/package.json'),'utf8'));
assert.equal(metadata.recorderRuntime.engine,'caibo');
for(const entry of await readdir(runtime,{recursive:true})) {
  assert.doesNotMatch(entry,/(^|[\\/])(?:recorder(?:[\\/]|$)|BililiveRecorder\.|(?:lib)?(?:coreclr|hostfxr|hostpolicy)\.|System\.Private\.CoreLib\.dll$)/i);
}
if(process.platform==='darwin'){
  const {liveIndexSyncPath}=await import(packaged('live-index-sync'));
  const native=liveIndexSyncPath();
  assert.equal(native,join(runtime,'resources','live-index-sync.node'));
  assert.ok((await lstat(native)).isFile());
  const sync=createRequire(import.meta.url)(native);
  assert.equal(typeof sync.fence,'function');
  assert.equal(typeof sync.stage,'function');
}
const {createApp}=await import(packaged('index'));
const {activeCapture,entry}=await import(packaged('bili-capture-channel'));
const {prepareCoreConfig}=await import(packaged('bilibili-config'));
const {alive}=await import(packaged('service-runtime'));
assert.equal(entry,join(components,'live-editor/server/bili-capture-worker.js'));
assert.ok((await lstat(entry)).isFile());
const root=await mkdtemp(join(await realpath(tmpdir()),'caibo-packaged-'));
let service,owner;
try {
  Object.assign(process.env,{CAIBO_BILIBILI_ENGINE:'legacy',RECORDER_PATH:join(root,'absent'),
    RECORDER_PORT:'17861',FFMPEG_PATH:join(runtime,'ffmpeg',binary('ffmpeg')),
    FFPROBE_PATH:join(runtime,'ffmpeg',binary('ffprobe'))});
  for(const version of [1,2]) {
    const directory=join(root,'format-'+version),file=join(directory,'config.json');
    await mkdir(directory);
    const original=JSON.stringify(version===1?{version,data:JSON.stringify({roomlist:[{id:123,enabled:false}],cookie:'private-marker'})}:
      {version,global:{Cookie:{HasValue:true,Value:'private-marker'}},rooms:[{RoomId:{HasValue:true,Value:123},AutoRecord:{HasValue:true}}]});
    await writeFile(file,original);
    const state={store:{root:directory},entries:new Map(),get:()=>undefined};
    await prepareCoreConfig(state,directory,()=>{});
    const migrated=await readFile(file,'utf8'),document=JSON.parse(migrated);
    assert.equal(document.version,3);
    assert.equal(document.rooms[0].RoomId.Value,123);
    assert.equal(document.rooms[0].AutoRecord.HasValue,true);
    assert.ok(!document.rooms[0].AutoRecord.Value);
    assert.ok(!migrated.includes('private-marker'));
    const backups=await readdir(join(directory,'recovery'));
    assert.equal(backups.length,1);
    assert.equal(await readFile(join(directory,'recovery',backups[0]),'utf8'),original);
  }
  const data=join(root,'data');
  const start=async()=>{
    service=await createApp({data,port:0,compact:false,preparation:false,updatesAutoCheck:false,
      projectRoot:process.platform==='win32'?resolve(components,'..'):components,
      recordingPolicyOptions:{fetcher:async()=>new Response('',{status:503})}});
    const platform=service.recorder.bilibili;
    for(let i=0;i<300 && !platform.online;i++) await delay(100);
    assert.ok(platform.online,platform.error);
    assert.equal(platform.ownedEndpoint.engine,'caibo');
    assert.ok(service.recorder.douyin.online && service.recorder.xiaohongshu.online);
    assert.deepEqual(await platform.api('room'),[]);
    return activeCapture(data);
  };
  owner=await start();
  assert.equal(owner.node,process.execPath);
  assert.equal(owner.entry,entry);
  await service.close();
  service=null;
  const adopted=await start();
  assert.equal(adopted.instance,owner.instance);
  assert.equal(adopted.pid,owner.pid);
  assert.ok(await service.recorder.stopIdle());
  assert.equal(activeCapture(data),null);
  for(let i=0;i<100 && alive(owner.pid);i++) await delay(50);
  assert.equal(alive(owner.pid),false);
  console.log(JSON.stringify({version:metadata.version,revision:metadata.buildRevision,platform:process.platform,
    engine:'caibo',oldRuntimeFiles:0,config:[1,2],providers:3,sameWriter:true,cleanExit:true}));
} finally {
  if (service) {
    try { if (service.recorder.bilibili.online) await service.recorder.stopIdle(); }
    finally { await service.close(); }
  }
  if (!activeCapture(join(root,'data'))) await rm(root,{recursive:true,force:true,maxRetries:3});
}
