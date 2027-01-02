// Offline rehearsal. Use the original beta pair, or the verified 0.5.1 to independent desktop transition.
// Run only against a disposable copy in a new QA directory. No signing
// credentials or production update endpoints are used.
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createServer} from 'node:http';
import {spawnSync,execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {once} from 'node:events';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {hashFile,installedId,WIN,MAC,verifyWindows,checkBase,deltaName} from '../server/update-delta.js';

const [dir,reference,fullFile,phase]=process.argv.slice(2);
const work=await fs.realpath(dir);
const mac=process.platform==='darwin';
const platform=mac?MAC:WIN;
const migration=process.env.CAIBO_TEST_INDEPENDENT_UPGRADE==='1';
const current=migration?{version:'0.5.1',revision:1,buildId:'0.5.1-r1'}:{version:'0.5.0',revision:1,buildId:'0.5.0-r1'};
const target=path.join(work,mac?'Recorder.app':'Recorder');
const next=migration?{version:'0.5.2',revision:Number(process.env.CAIBO_TEST_TARGET_REVISION||1)}:{version:'0.5.0',revision:2};
if(migration)assert.ok(Number.isSafeInteger(next.revision)&&next.revision>=1&&next.revision<=99999);
const to=next.version+'-r'+next.revision,name=deltaName(platform,current.buildId,to);
// For migration tests, run the old editor's actual update and apply logic
// from a verified temporary installation, including its shipped helper.
const source=migration?pathToFileURL(path.join(target,mac?'Contents/Resources':'程序组件','live-editor/server')+path.sep):
  new URL('../server/',import.meta.url);
const {Updates,packageName,CAIBAO_UPDATE_URL}=await import(new URL('updates.js',source));
const {AutoUpdate}=await import(new URL('auto-update.js',source));
const {UPDATE_KEY_ID}=await import(new URL('update-trust.js',source));
const fallback=phase==='fallback';
const cache=path.join(work,fallback?'fallback-client':'client');
const patch=JSON.parse(await fs.readFile(path.join(work,name+'.json'),'utf8'));
const full={name:packageName(next.version,platform),size:(await fs.stat(fullFile)).size,sha256:await hashFile(fullFile)};
if(migration)assert.equal(full.sha256,process.env.CAIBO_TEST_FULL_SHA256);
else assert.equal(full.sha256,mac?'fad1d928ee50d075db0e7d9c1027792e11bba7ad583c8c936af9f99e2698e243':
  '619033550a26f7e1927ed999d992ebbf773fd3d2b0d293f4ffae5af938a1ad62');
assert.equal(patch.full,full.sha256);
assert.equal(patch.name,name);
assert.equal(await hashFile(path.join(work,name)),patch.sha256);
assert.ok(mac||process.platform==='win32'&&process.env.GITHUB_ACTIONS==='true');
assert.equal(await fs.realpath(target),target);
assert.equal(await installedId(target,platform),current.buildId);
await checkBase(target,platform,patch);
if(!mac)await verifyWindows(target,patch.base);
if(phase==='preflight'){
  console.log('OLD_INSTALLATION_VERIFIED');
  process.exit(0);
}

async function downloadAndPrepare(){
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  function signed(beta){
    const version=beta?next.version:'0.4.19',revision=beta?next.revision:1;
    const platforms={};
    for(const os of [WIN,MAC]){
      if(beta&&mac&&os===WIN)continue;
      platforms[os]=beta&&os===platform?{...full,deltas:[patch]}:
        {name:packageName(version,os),size:1,sha256:'0'.repeat(64)};
    }
    const data=Buffer.from(JSON.stringify({schema:1,channel:beta?'beta':'stable',version,revision,
      buildId:version+'-r'+revision,notes:['QA'],platforms}));
    return Buffer.from(JSON.stringify({schema:1,keyId:UPDATE_KEY_ID,data:data.toString('base64'),
      signature:sign(null,data,privateKey).toString('base64')}));
  }
  let metadata=0,bytes=0,downloads=0,fullBytes=0;
  const server=createServer((req,res)=>{
    if(['/stable','/beta'].includes(req.url)){
      const data=signed(req.url==='/beta');
      metadata+=data.length;
      return res.end(data);
    }
    if(fallback&&req.url==='/'+full.name){
      const stream=createReadStream(fullFile);
      stream.on('data',chunk=>{fullBytes+=chunk.length;});
      return stream.pipe(res);
    }
    if(req.url!=='/'+name){res.writeHead(404);return res.end();}
    downloads++;
    const stream=createReadStream(path.join(work,name));
    if(fallback)stream.once('data',chunk=>{chunk[0]^=1;});
    stream.on('data',chunk=>{bytes+=chunk.length;});
    stream.pipe(res);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const fetcher=(url,init)=>{
    const route=url===CAIBAO_UPDATE_URL?'stable':url.endsWith('-update.json')?'beta':path.basename(url);
    return fetch('http://127.0.0.1:'+server.address().port+'/'+route,init);
  };
  const settings=new Map([['update-beta-enabled',true]]);
  const store={root:cache,transaction:fn=>fn(),all:()=>[],setting(k,...v){
    if(v.length)settings.set(k,v[0]);
    return settings.get(k);
  }};
  let busy=true;
  const activity=()=>({updateBusy:busy});
  const updates=new Updates(store,{current,platform,activity,fetcher,installationRoot:target,mirrorPublicKey:publicKey});
  try{
    const view=await updates.check();
    assert.equal(view.candidate?.incremental,true,JSON.stringify(view));
    updates.download(to,true);
    await updates.downloadTask;
    assert.equal(updates.status,'ready',updates.error);
    await assert.rejects(updates.installPath(),/录制/);
    busy=false;
    if(fallback){
      assert.equal(await hashFile(await updates.installPath()),full.sha256);
      assert.equal(updates.candidate.name,full.name);
      assert.equal(fullBytes,full.size);
      assert.equal(settings.get('update-delta-skip'),patch.sha256);
      assert.deepEqual(await fs.readdir(updates.root),[full.name]);
      await updates.clearCache();
      console.log('FALLBACK_VERIFIED',JSON.stringify({damaged:bytes,fullBytes}));
      return;
    }
    assert.equal(await hashFile(await updates.installPath()),patch.sha256);
    assert.equal(downloads,1);
    assert.equal(bytes,patch.size);
    const result={platform,from:current.buildId,to,full:full.size,bytes,metadata,downloads,
      savedPercent:+(100-100*bytes/full.size).toFixed(3),sha256:patch.sha256,busyBlocked:true};
    console.log('DELTA_DOWNLOADED',JSON.stringify(result));
    const agent=new AutoUpdate({updates,activity,projectRoot:target,
      appRoot:path.join(target,'Contents/Resources/live-editor'),
      runtime:{clients:new Map([['qa',{pid:process.pid}]])},quit:async()=>({quitAccepted:true})});
    assert.equal((await agent.apply({target,guiPid:process.pid})).quitAccepted,true);
    await fs.writeFile(path.join(work,'transfer.json'),JSON.stringify({...result,ticket:agent.applicationRecord.ticket}),{flag:'wx'});
  }finally{
    server.close();
    await updates.close();
  }
}

async function checkMac(dir='Contents'){
  let count=0;
  const files=await fs.readdir(path.join(reference,dir));
  assert.deepEqual((await fs.readdir(path.join(target,dir))).sort(),files.sort());
  for(const entry of files){
    const file=path.join(dir,entry);
    const before=await fs.lstat(path.join(reference,file)),after=await fs.lstat(path.join(target,file));
    assert.equal(before.mode&0o777,after.mode&0o777,file);
    if(before.isDirectory())count+=await checkMac(file);
    else{
      assert.equal(await hashFile(path.join(target,file)),await hashFile(path.join(reference,file)),file);
      count++;
    }
  }
  return count;
}
if(fallback){await fs.mkdir(cache);await downloadAndPrepare();}
else if(phase==='child')await downloadAndPrepare();
else{
  await fs.mkdir(cache);
  const installedNode=path.join(target,mac?'Contents/Resources/runtime/node/node':'程序组件/runtime/node/node.exe');
  const child=spawnSync(installedNode,[fileURLToPath(import.meta.url),work,reference,fullFile,'child'],{
    stdio:'inherit',timeout:150000,env:{...process.env,CAIBO_DATA_ROOT:path.join(work,'data'),
      CAIBO_EXPORT_ROOT:path.join(work,'exports'),NO_RECORDER:'1'}});
  assert.equal(child.status,0);
  const result=JSON.parse(await fs.readFile(path.join(work,'transfer.json'),'utf8'));
  const folder=path.join(cache,'updates','apply-'+result.ticket);
  let status;
  for(let i=0;i<900;i++){
    status=JSON.parse(await fs.readFile(path.join(folder,'status.json'),'utf8'));
    if(['error','done'].includes(status.status))break;
    await delay(200);
  }
  if(status.status!=='done'&&!mac)
    console.log((await fs.readFile(path.join(folder,'installer.log'),'utf-8').catch(()=>'' )).slice(-3200));
  assert.equal(status.status,'done',JSON.stringify(status));
  assert.equal(status.cleanupReady,true);
  assert.equal(await installedId(target,platform),to);
  if(mac)execFileSync('/usr/bin/codesign',['--verify','--deep','--strict',target]);
  result.files=mac?await checkMac():(await verifyWindows(target,patch.result)).length+1;
  result.helper=status.status;
  delete result.ticket;
  await fs.writeFile(path.join(work,'result.json'),JSON.stringify(result,null,2),{flag:'wx'});
  console.log('NATIVE_DELTA_OK',JSON.stringify(result));
}
