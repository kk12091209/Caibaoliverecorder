import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {MAC,WIN,MAC_INDEX,WIN_INDEX,deltaName,validDelta,safePath,hashFile,reconstructMac,windowsEntries} from '../server/update-delta.js';
import {Updates,validateUpdate,UPDATE_REPOSITORY,packageName,CAIBAO_UPDATE_URL} from '../server/updates.js';
import {UPDATE_KEY_ID} from '../server/update-trust.js';
import {macDeltaFile} from '../scripts/create-update-delta.mjs';
import {attachDeltas} from '../scripts/attach-update-deltas.mjs';
import {withDeltas} from '../scripts/create-update-manifest.mjs';

const from='0.5.0-r1',to='0.5.0-r2',current={version:'0.5.0',revision:1,buildId:from};
const digest=data=>createHash('sha256').update(data).digest('hex');
const keys=generateKeyPairSync('ed25519');
const signed=value=>{
  const body=Buffer.from(JSON.stringify(value));
  return {schema:1,keyId:UPDATE_KEY_ID,data:body.toString('base64'),signature:sign(null,body,keys.privateKey).toString('base64')};
};
async function temporary(t){
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'cb-delta-')));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  return root;
}
async function write(root,file,data){
  await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true,mode:0o755});
  await fs.writeFile(path.join(root,file),data);
}
async function installation(root,platform,revision){
  const info=platform===WIN?'程序组件/live-editor/package.json':'Contents/Resources/live-editor/package.json';
  await write(root,info,JSON.stringify({version:'0.5.0',buildRevision:revision}));
  await write(root,platform===WIN?WIN_INDEX:MAC_INDEX,'index'+revision);
  if(platform===WIN)await write(root,'程序组件/installation-owner.txt','Caibo.LiveRecorder\r\n'+root+'\r\n');
}
async function fixture(t,platform=WIN){
  const root=await temporary(t),app=path.join(root,'App');
  await installation(app,platform,1);
  const data=Buffer.alloc(8192,7),patch=Buffer.from('small');
  const item={schema:1,from,name:deltaName(platform,from,to),base:digest('index1'),result:digest('index2'),
    size:patch.length,sha256:digest(patch),full:digest(data)};
  const platforms=Object.fromEntries([WIN,MAC].map(p=>[p,{name:packageName('0.5.0',p),size:data.length,sha256:digest(data)}]));
  const full=platforms[platform];
  full.deltas=[item];
  const manifest={schema:1,version:'0.5.0',revision:2,buildId:to,channel:'stable',notes:['QA'],platforms};
  const calls=[],settings=new Map();
  const store={root,all:()=>[],transaction:f=>f(),setting(k,...v){
    if(v.length)settings.set(k,v[0]);return settings.get(k);
  }};
  const f={root,app,data,patch,item,full,manifest,store,calls};
  const fetcher=async(url,{signal})=>{
    calls.push(url);
    if(url===CAIBAO_UPDATE_URL)return Response.json(f.envelope??signed(manifest));
    if(url.endsWith('/'+item.name))return f.respond?f.respond(signal):new Response(patch);
    assert.ok(url.endsWith('/'+full.name));
    return new Response(f.fullBody??data);
  };
  f.start=(installed=current)=>{
    const updates=new Updates(store,{current:installed,platform,installationRoot:app,fetcher,
      mirrorPublicKey:keys.publicKey,activity:()=>({updateBusy:!!f.busy})});
    t.after(()=>updates.close());
    return updates;
  };
  f.u=f.start();
  f.get=async()=>{f.u.download(to,true);await f.u.downloadTask;};
  return f;
}

for(const platform of [WIN,MAC])test(platform+' signed exact revision, restart and same-build promotion',async t=>{
  const f=await fixture(t,platform);
  const {candidate}=await f.u.check();
  assert.equal(candidate.incremental,true);
  assert.equal(candidate.fullSize,f.data.length);
  for(const field of ['delta','deltas','full','url','sha256'])assert.ok(!(field in candidate));
  await f.get();
  assert.deepEqual(f.calls,[CAIBAO_UPDATE_URL,'https://github.com/'+UPDATE_REPOSITORY+'/releases/download/v0.5.0/'+f.item.name]);
  f.busy=true;
  await assert.rejects(f.u.installPath(),/录制/);
  f.busy=false;
  await f.u.close();
  const retry=f.start();
  assert.equal((await retry.check()).status,'ready');
  assert.deepEqual(await fs.readFile(await retry.installPath()),f.patch);
  await retry.close();
  const installed=f.start({version:'0.5.0',revision:2,buildId:to});
  assert.equal((await installed.check()).status,'current');
  assert.equal(f.store.setting('update-installed-build').sha256,digest(f.data));
  await installed.clearCache();
  assert.equal(f.store.setting('update-download'),null);
});

test('unmatched, oversized, duplicate, unowned and legacy inputs retain the complete installer',async t=>{
  for(const bad of ['wrong-base','wrong-digest','oversize','duplicate','foreign','owner','legacy']){
    const f=await fixture(t);
    if(bad==='wrong-base')f.item.base=digest('other');
    if(bad==='wrong-digest')f.item.full=digest('other');
    if(bad==='oversize')f.item.size=f.data.length;
    if(bad==='duplicate')f.full.deltas.push(f.item);
    if(bad==='foreign')f.item.name='../other.exe';
    if(bad==='owner')await write(f.app,'程序组件/installation-owner.txt','different');
    if(bad==='legacy')delete f.full.deltas;
    assert.equal((await f.u.check()).candidate.name,f.full.name,bad);
    await f.get();
    assert.deepEqual(await fs.readFile(await f.u.installPath()),f.data);
  }
});
test('missing or replaced GitHub delta cannot replace the verified full download',async t=>{
  const f=await fixture(t);
  const asset=row=>({...row,state:'uploaded',digest:'sha256:'+row.sha256,
    browser_download_url:'https://github.com/'+UPDATE_REPOSITORY+'/releases/download/v0.5.0/'+row.name});
  const release={tag_name:'v0.5.0',prerelease:false,assets:[asset(f.full)]};
  const get=()=>validateUpdate(release,f.manifest,current,WIN);
  assert.deepEqual(get().deltas,[]);
  release.assets.push(asset(f.item));
  assert.deepEqual(get().deltas,[f.item]);
  release.assets[1].browser_download_url='https://example.com/patch';
  assert.deepEqual(get().deltas,[]);
  f.envelope={...signed(f.manifest),signature:'invalid'};
  assert.equal((await f.u.check()).status,'error');
  assert.equal(f.calls.length,1);
});
test('damaged or missing patch, base change after check, and invalid full download',async t=>{
  for(const mode of ['bad','unavailable','changed','both']){
    const f=await fixture(t);
    await f.u.check();
    if(mode==='changed')await write(f.app,WIN_INDEX,'changed');
    f.respond=()=>mode==='unavailable'?new Response(null,{status:404}):new Response(Buffer.alloc(f.patch.length));
    if(mode==='both')f.fullBody=Buffer.alloc(f.data.length);
    await f.get();
    assert.equal(f.u.candidate.name,f.full.name);
    assert.equal(f.u.snapshot().received,f.data.length);
    if(mode==='both'){
      await assert.rejects(f.u.installPath());
      assert.equal(f.store.setting('update-download'),undefined);
    }else{
      assert.deepEqual(await fs.readFile(await f.u.installPath()),f.data);
      assert.deepEqual(await fs.readdir(f.u.root),[f.full.name]);
      assert.equal((await f.start().check()).status,'ready');
    }
  }
});
test('explicit cancellation never switches to a full download',async t=>{
  const f=await fixture(t,MAC);
  await f.u.check();
  f.respond=signal=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  const task=f.get();
  while(f.calls.length<2)await wait(1);
  f.u.cancel();await task;
  assert.equal(f.calls.length,2);assert.match(f.u.error,/取消/);
  assert.equal(f.store.setting('update-delta-skip'),undefined);
});
test('signed inventory binds original and uploaded payloads to the exact native report',async t=>{
  const {root,item,full,patch}=await fixture(t);
  const report={version:'0.5.0',buildRevision:2,buildId:to,assets:{[full.name]:{bytes:full.size,sha256:full.sha256}}};
  const input=path.join(root,'windows-build.json'),out=path.join(root,'new-report.json');
  const file=path.join(root,item.name);
  await fs.writeFile(input,JSON.stringify(report));await fs.writeFile(file+'.json',JSON.stringify(item));
  await fs.writeFile(file,'changed');
  await assert.rejects(attachDeltas(input,out,[file+'.json']));
  await fs.writeFile(file,patch);
  await attachDeltas(input,out,[file+'.json']);
  assert.deepEqual(JSON.parse(await fs.readFile(out,'utf8')),{...report,deltas:[item]});
  const release={assets:[{state:'uploaded',name:item.name,digest:'sha256:'+item.sha256,size:item.size}]};
  assert.throws(()=>withDeltas(release,{...report,deltas:[item,item]},WIN,full));
  assert.throws(()=>withDeltas(release,{...report,deltas:[{...item,sha256:digest('other')}]},WIN,full));
  assert.ok(!validDelta(item,MAC,to,full));
});
test('inventory path and payload bounds reject unsafe components',()=>{
  for(const name of ['../dest','a/./b','a\\b','/absolute','A:/path','x/aux.dll','foo//bar','a.','dir/name:stream'])
    assert.throws(()=>safePath(name));
  assert.throws(()=>windowsEntries(Buffer.from('{"files":[]}')));
});

test('Mac reconstruction verifies unchanged bytes, sparse differences, payload bounds and exact target', {skip:process.platform==='win32'},async t=>{
  const f=await fixture(t,MAC),next=path.join(f.root,'next'),file=path.join(f.root,'bundle');
  await installation(next,MAC,2);
  const bin='Contents/MacOS/CaiboDesktop';
  const first=Buffer.alloc(32000,5),second=Buffer.from(first);
  for(let i=0;i<first.length;i++)first[i]=second[i]=(i*7+i*i)%239;
  second[3]^=8;
  for(const root of [f.app,next]){
    await write(root,'Contents/Info.plist','same');
    await write(root,bin,root===next?second:first);
  }
  await write(f.app,'Contents/obsolete','old');
  await macDeltaFile(f.app,next,file,f.item,to);
  const stage=async()=>fs.mkdtemp(path.join(f.root,'staged-'));
  const after=await stage();
  await reconstructMac(f.app,after,file,f.item,to);
  assert.equal(await hashFile(path.join(after,bin)),digest(second));
  await assert.rejects(fs.access(path.join(after,'Contents/obsolete')));
  await assert.rejects(reconstructMac(f.app,after,file,f.item,to));
  await write(f.app,bin,Buffer.alloc(first.length));
  await assert.rejects(reconstructMac(f.app,await stage(),file,f.item,to));
  await write(f.app,bin,first);
  await write(f.app,'Contents/Info.plist','modified');
  await assert.rejects(reconstructMac(f.app,await stage(),file,f.item,to));
  await write(f.app,'Contents/Info.plist','same');
  await fs.appendFile(file,'extra');
  await assert.rejects(reconstructMac(f.app,await stage(),file,f.item,to));
  assert.equal(await hashFile(path.join(f.app,bin)),digest(first));
});
