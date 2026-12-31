import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { generateKeyPairSync,sign,createHash } from 'node:crypto';
import { Store } from '../server/store.js';
import { fingerprint } from '../server/storage-files.js';
import { Updates, newerRelease, validateUpdate, githubFetch, UPDATE_REPOSITORY, packageName } from '../server/updates.js';
import {createApp,fetch} from './helpers/authenticated-app.js';
import packageInfo from '../package.json' with {type:'json'};
import {UPDATE_KEY_ID} from '../server/update-trust.js';
const keys=generateKeyPairSync('ed25519');
const signed=value=>{const bytes=Buffer.from(JSON.stringify(value));return {schema:1,keyId:UPDATE_KEY_ID,data:bytes.toString('base64'),signature:sign(null,bytes,keys.privateKey).toString('base64')};};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const current={version:'0.1.6',revision:2};
function publication(platform='win32-x64',revision=3,version='0.1.6'){
  const bytes=Buffer.from('verified update package\n'),tag_name='v'+version,name=packageName(version,platform);
  const manifest={schema:1,version,revision,notes:['修复测试问题'],platforms:{[platform]:{name,size:bytes.length,sha256:sha(bytes)}}};
  const manifestBytes=Buffer.from(JSON.stringify(signed(manifest)));
  const asset=(name,bytes)=>({name,size:bytes.length,state:'uploaded',digest:'sha256:'+sha(bytes),browser_download_url:`https://github.com/${UPDATE_REPOSITORY}/releases/download/${tag_name}/${name}`});
  const release={tag_name,draft:false,prerelease:version.includes('-beta.'),assets:[asset('caibao-update.json',manifestBytes),asset(name,bytes)]};
  return {bytes,manifest,manifestBytes,release,name};
}
async function fixture(t,options={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-updates-')),store=new Store(root),published=publication(options.platform),calls=[];
  const fetcher=async(url,init)=>{calls.push(url);if(url.includes('api.github.com'))return Response.json(published.release);if(url.endsWith('caibao-update.json'))return new Response(published.manifestBytes);return new Response(published.bytes);};
  const updates=new Updates(store,{current,platform:'win32-x64',fetcher,mirrorPublicKey:keys.publicKey,mirror:false,...options});
  t.after(async()=>{await updates.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  return {root,store,updates,published,calls,fetcher};
}
async function downloaded(f){await f.updates.check();f.updates.download(f.updates.candidate.key);await f.updates.downloadTask;}

test('startup checks even when a previous run checked today, keeps periodic checks bounded, and honors opt out',async t=>{
  let now=200000;const f=await fixture(t,{now:()=>now});
  f.updates.checkedAt=now;
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  f.updates.start();const timer=f.updates.timer;f.updates.start();assert.equal(f.updates.timer,timer);
  t.mock.timers.tick(4999);assert.equal(f.calls.length,0);
  t.mock.timers.tick(1);await f.updates.checkTask;assert.equal(f.calls.length,2);assert.equal(f.updates.status,'available');
  now+=3600000;t.mock.timers.tick(3600000);assert.equal(f.calls.length,2);
  now+=86400000;await f.updates.autoCheck();assert.equal(f.calls.length,4);
  f.updates.setEnabled(false);now+=86400000;await f.updates.autoCheck({startup:true});assert.equal(f.calls.length,4);
  f.updates.setEnabled(true);await f.updates.checkTask;assert.equal(f.calls.length,6);
});

test('next-version reminder preference survives restart and elapsed days, without blocking a newer release or manual download',async t=>{
  let now=200000;const f=await fixture(t,{now:()=>now});Object.assign(f.published,publication('win32-x64',1,'0.2.8'));
  await f.updates.check();assert.equal(f.updates.ignoreVersion('0.2.8').ignored,true);
  assert.equal(f.updates.snapshot().enabled,true);assert.equal(f.updates.snapshot().deferred,false);
  now+=30*86400000;assert.equal(f.updates.snapshot().ignored,true);await f.updates.close();
  const store=new Store(f.root),restarted=new Updates(store,{current,platform:'win32-x64',mirrorPublicKey:keys.publicKey,mirror:false,fetcher:f.fetcher,now:()=>now});
  try {
  await restarted.check();assert.equal(restarted.snapshot().ignored,true);
  restarted.download('0.2.8');await restarted.downloadTask;assert.equal(restarted.status,'ready');
  assert.throws(()=>restarted.requestInstall('0.2.9'),/更新信息已变化/);
  assert.equal(restarted.snapshot().autoInstall,false);
  Object.assign(f.published,publication('win32-x64',1,'0.2.9'));now+=60001;
  await restarted.check();assert.equal(restarted.candidate.version,'0.2.9');assert.equal(restarted.snapshot().ignored,false);
  assert.throws(()=>restarted.ignoreVersion('0.2.8'),/更新信息已变化/);
  assert.equal(store.setting('update-ignored-version'),'0.2.8');
  } finally {await restarted.close();store.close();}
});

test('reminder API validates the displayed version and full request before storing an ignore preference',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-update-reminder-api-'));
  const app=await createApp({data:root,noRecorder:true,preparation:false,compact:false,updatesAutoCheck:false});
  t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});});await app.startupRecovery;
  app.updates.candidate={key:'0.2.8',version:'0.2.8',notes:['测试说明'],size:10};app.updates.status='available';
  const post=async input=>fetch(app.runtime.origin+'/api/updates/ignore',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});
  for(const input of [null,[],{},true,{key:null},{key:'0.2.7'},{key:'0.2.8',unknown:true}]){
    assert.equal((await post(input)).status,400);assert.equal(app.snapshot().updates.ignored,false);
  }
  const response=await post({key:'0.2.8'});assert.equal(response.status,200);assert.equal((await response.json()).ignored,true);
  app.updates.candidate={...app.updates.candidate,key:'0.2.9',version:'0.2.9'};
  assert.equal(app.snapshot().updates.ignored,false);assert.equal((await post({key:'0.2.8'})).status,400);
});

test('相同版本依靠修订号更新，较老版本和修订不会降级',()=>{
  assert.equal(newerRelease({...current,revision:3},current),true);
  assert.equal(newerRelease(current,current),false);
  assert.equal(newerRelease({version:'0.1.5',revision:999},current),false);
  assert.equal(newerRelease({version:'0.1.7',revision:1},current),true);
  for(const version of ['v0.1.6','0.1.6-beta','../../x','1.2'])assert.throws(()=>newerRelease({version,revision:3},current));
  assert.throws(()=>newerRelease({...current,revision:0},current));
});
test('0.1.7 起只按版本号更新，旧版客户端仍能升级',()=>{
  assert.equal(newerRelease({version:'0.1.7',revision:1},{version:'0.1.6',revision:6}),true);
  assert.equal(newerRelease({version:'0.1.7',revision:999},{version:'0.1.7'}),false);
  assert.equal(newerRelease({version:'0.1.8'},{version:'0.1.7'}),true);
  assert.equal(newerRelease({version:'0.1.6',revision:999},{version:'0.1.7'}),false);
});
test('Windows 与 Mac 只选择各自的安装包',()=>{
  for(const platform of ['win32-x64','darwin-arm64']){
    const p=publication(platform);assert.equal(validateUpdate(p.release,p.manifest,current,platform).name,p.name);
    assert.throws(()=>validateUpdate(p.release,p.manifest,current,'linux-x64'));
  }
});
test('拒绝草稿、预发布、错误版本以及附件清单不一致',()=>{
  for(const mutate of [p=>p.release.draft=true,p=>p.release.prerelease=true,p=>p.release.tag_name='v0.1.7',p=>p.release.assets[1].digest='sha256:'+'0'.repeat(64),p=>p.manifest.platforms['win32-x64'].size++,p=>p.release.assets.push(p.release.assets[1]),p=>p.manifest.notes=['x'.repeat(501)]]){
    const p=publication();mutate(p);assert.throws(()=>validateUpdate(p.release,p.manifest,current,'win32-x64'));
  }
});
test('仅联系固定 GitHub 仓库及发布 CDN，拒绝跳转到本机和其他站点',async()=>{
  for(const target of ['http://127.0.0.1:1234/test','https://evil.example/test','file:///tmp/test','https://user@release-assets.githubusercontent.com/x']){
    let calls=0;
    await assert.rejects(githubFetch(`https://github.com/${UPDATE_REPOSITORY}/releases/download/v0.1.6/test`,{fetcher:async()=>{calls++;return new Response(null,{status:302,headers:{location:target}});}}),/不受信任/);
    assert.equal(calls,1);
  }
  let calls=0;
  const response=await githubFetch(`https://github.com/${UPDATE_REPOSITORY}/releases/download/v0.1.6/test`,{fetcher:async()=>++calls===1?new Response(null,{status:302,headers:{location:'https://release-assets.githubusercontent.com/file?signature=test'}}):new Response('ok')});
  assert.equal(await response.text(),'ok');assert.equal(calls,2);
});
test('检查合并并发请求并复用近期成功结果；稍后提醒针对具体修订持久保存',async t=>{
  let now=200000;const f=await fixture(t,{now:()=>now});
  await Promise.all([f.updates.check(),f.updates.check()]);assert.equal(f.calls.length,2);
  assert.equal(f.updates.snapshot().candidate.revision,3);
  assert.equal(f.updates.defer().deferred,true);
  await f.updates.check();assert.equal(f.calls.length,2);
  assert.match(f.updates.snapshot().checkNotice,/最近的检查结果/);
  now+=86400001;assert.equal(f.updates.snapshot().deferred,false);
  await f.updates.check();assert.equal(f.calls.length,4);
});
test('正常连续点击不报频繁、不重复访问 GitHub，也不伪造新的检查时间',async t=>{
  for(const platform of ['win32-x64','darwin-arm64']){
    let now=200000;const f=await fixture(t,{platform,now:()=>now});
    const first=await f.updates.check();
    for(let i=0;i<12;i++){
      now+=2000;const result=await f.updates.check();
      assert.equal(result.status,'available');assert.equal(result.error,'');assert.equal(result.checkedAt,first.checkedAt);assert.equal(result.candidate.key,first.candidate.key);
    }
    assert.equal(f.calls.length,2);
    now=260000;const refreshed=await f.updates.check();
    assert.equal(f.calls.length,4);assert.equal(refreshed.checkedAt,now);assert.equal(refreshed.checkNotice,'');
  }
});
test('普通网络失败十秒后即可重试，等待期间不把失败当成最新版本',async t=>{
  let now=200000,attempts=0;const f=await fixture(t,{now:()=>now});
  f.updates.fetcher=async(...args)=>{if(attempts++===0)throw Error('network unavailable');return f.fetcher(...args);};
  await f.updates.check();assert.equal(f.updates.status,'error');assert.equal(f.updates.checkedAt,0);
  now+=9999;const waiting=await f.updates.check();assert.equal(attempts,1);assert.equal(waiting.status,'error');assert.match(waiting.checkNotice,/几秒/);
  now++;const recovered=await f.updates.check();assert.equal(attempts,3);assert.equal(recovered.status,'available');assert.equal(recovered.error,'');
});
test('普通 403 不误报频繁；真正限流按照响应头确定重试时间',async()=>{
  const url=`https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`,now=1700000000000;
  const cases=[
    {status:403,headers:{},message:'Forbidden',expected:0},
    {status:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':String((now+120000)/1000)},expected:now+120000},
    {status:403,headers:{},message:'You have exceeded a secondary rate limit.',expected:now+60000},
    {status:429,headers:{'retry-after':'20'},expected:now+20000},
    {status:429,headers:{'retry-after':new Date(now+90000).toUTCString()},expected:now+90000},
    {status:429,headers:{'retry-after':'invalid','x-ratelimit-remaining':'0','x-ratelimit-reset':'NaN'},expected:now+60000},
    {status:403,headers:{'retry-after':'30','x-ratelimit-remaining':'0','x-ratelimit-reset':String((now+120000)/1000)},expected:now+120000}
  ];
  for(const c of cases)await assert.rejects(githubFetch(url,{now:()=>now,fetcher:async()=>Response.json({message:c.message||'limit'},{status:c.status,headers:c.headers})}),error=>{
    assert.equal(error.retryAt||0,c.expected);assert.equal(error.updateError,true);
    assert.match(error.message,c.expected?/更新服务暂时限制/:/拒绝了请求/);assert.doesNotMatch(error.message,/过于频繁/);return true;
  });
});
test('响应头已确认限流时立即取消响应流，不等待错误正文',async()=>{
  const url=`https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`,now=1700000000000;
  for(const status of [403,429]){
    let canceled=false;
    const body=new ReadableStream({cancel(){canceled=true;}});
    await assert.rejects(githubFetch(url,{now:()=>now,fetcher:async()=>new Response(body,{status,headers:{'retry-after':'60'}})}),error=>error.retryAt===now+60000);
    assert.equal(canceled,true);
  }
});
test('服务器限流期间不重复请求，重启后保留等待时间，到期手动检查可恢复',async t=>{
  let now=1700000000000,calls=0;const f=await fixture(t,{now:()=>now});
  f.updates.fetcher=async()=>{calls++;return Response.json({message:'API rate limit exceeded'},{status:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':String((now+120000)/1000)}});};
  const limited=await f.updates.check();assert.equal(limited.retryAt,now+120000);assert.equal(limited.status,'error');assert.equal(limited.checkedAt,0);
  for(let i=0;i<10;i++)await f.updates.check();assert.equal(calls,1);
  await f.updates.close();
  const restarted=new Updates(f.store,{current,mirrorPublicKey:keys.publicKey,mirror:false,platform:'win32-x64',now:()=>now,fetcher:f.fetcher});t.after(()=>restarted.close());
  assert.equal((await restarted.check()).retryAt,limited.retryAt);assert.equal(f.calls.length,0);
  now=limited.retryAt;const recovered=await restarted.check();assert.equal(f.calls.length,2);assert.equal(recovered.status,'available');assert.equal(recovered.retryAt,0);assert.equal(recovered.error,'');
});
test('再次检查遭遇服务器限流仍保留已验证的可用更新和安装包',async t=>{
  let now=200000;const f=await fixture(t,{now:()=>now});await downloaded(f);const ready=f.updates.ready,checkedAt=f.updates.checkedAt;
  now+=60000;f.updates.fetcher=async()=>new Response(null,{status:429,headers:{'retry-after':'60'}});
  const state=await f.updates.check();assert.equal(state.status,'ready');assert.equal(state.candidate.key,ready.key);assert.equal(state.checkedAt,checkedAt);
  assert.equal(await f.updates.installPath(),ready.file);
});
test('关闭自动检查仍允许手动检查；网络超时不会永久保持检查中',async t=>{
  const f=await fixture(t,{checkTimeoutMs:20});f.updates.setEnabled(false);f.updates.autoCheck();assert.equal(f.calls.length,0);
  await f.updates.check();assert.equal(f.updates.status,'available');
  f.updates.lastAttempt=0;
  f.updates.fetcher=async(url,{signal})=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  const keepAlive=setTimeout(()=>{},1000);try{await f.updates.check();}finally{clearTimeout(keepAlive);}
  assert.equal(f.updates.status,'available');assert.match(f.updates.error,/检查更新失败/);assert.equal(f.updates.checkTask,null);
});
test('清单校验失败时不提供下载，也不访问被篡改的地址',async t=>{
  const f=await fixture(t);f.published.manifestBytes=Buffer.from('tampered');await f.updates.check();
  assert.equal(f.updates.status,'error');assert.equal(f.updates.candidate,null);assert.throws(()=>f.updates.download('0.1.6-r3'));
  f.updates.lastAttempt=0;f.published.release.assets[0].browser_download_url='http://localhost/private';
  await f.updates.check();assert.ok(f.calls.every(url=>url.startsWith('https://')));
});
test('下载通过大小和 SHA 校验后才可打开，重复点击不会重复下载',async t=>{
  const f=await fixture(t);await f.updates.check();f.updates.download(f.updates.candidate.key);f.updates.download(f.updates.candidate.key);await f.updates.downloadTask;
  assert.equal(f.calls.length,3);assert.equal(f.updates.status,'ready');
  const file=await f.updates.installPath();assert.deepEqual(await fs.readFile(file),f.published.bytes);
  assert.deepEqual(await fs.readdir(f.updates.root),[f.published.name]);
});
test('录制或导出期间拒绝安装；本地安装包被改动后也拒绝安装',async t=>{
  let active=false;const f=await fixture(t,{activity:()=>({requiresExitConfirmation:active})});await downloaded(f);
  active=true;assert.match(f.updates.snapshot().installBlocked,/等待当前录制/);await assert.rejects(f.updates.installPath(),/等待当前录制/);
  active=false;await fs.writeFile(f.updates.ready.file,Buffer.alloc(f.published.bytes.length));await assert.rejects(f.updates.installPath(),/校验失败/);
});
test('错误或超大的下载不替换已存在文件，并清理自己的临时文件',async t=>{
  for(const extra of [0,1]){
    const f=await fixture(t);await fs.mkdir(f.updates.root);const file=path.join(f.updates.root,f.published.name);await fs.writeFile(file,'keep previous');
    f.updates.fetcher=async(url,init)=>url.endsWith('.exe')?new Response(Buffer.alloc(f.published.bytes.length+extra)):f.fetcher(url,init);
    await downloaded(f);assert.equal(f.updates.status,'available');assert.match(f.updates.error,/校验失败|大小不符/);
    assert.equal(await fs.readFile(file,'utf8'),'keep previous');assert.deepEqual(await fs.readdir(f.updates.root),[f.published.name]);
  }
});
test('取消和退出能够结束下载并清理临时文件',async t=>{
  for(const close of [false,true]){
    const f=await fixture(t);let started;const ready=new Promise(resolve=>started=resolve);
    f.updates.fetcher=async(url,init)=>url.endsWith('.exe')?new Response(new ReadableStream({start(controller){init.signal.addEventListener('abort',()=>controller.error(init.signal.reason),{once:true});controller.enqueue(new Uint8Array([1]));started();}})):f.fetcher(url,init);
    await f.updates.check();f.updates.download(f.updates.candidate.key);await ready;
    if(close)await f.updates.close();else {f.updates.cancel();await f.updates.downloadTask;}
    assert.equal(f.updates.downloadTask,null);assert.equal(f.updates.ready,null);assert.deepEqual(await fs.readdir(f.updates.root),[]);
  }
});
test('拒绝更新缓存符号链接，保留链接外的文件',async t=>{
  const f=await fixture(t),outside=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-update-outside-'));
  t.after(()=>fs.rm(outside,{recursive:true,force:true}));await fs.writeFile(path.join(outside,'keep'),'safe');
  try{await fs.symlink(outside,f.updates.root,process.platform==='win32'?'junction':'dir');}catch(error){if(error.code==='EPERM'){t.skip('symlink not permitted');return;}throw error;}
  await downloaded(f);assert.equal(f.updates.status,'available');assert.match(f.updates.error,/目录不安全/);assert.equal(await fs.readFile(path.join(outside,'keep'),'utf8'),'safe');
});
test('重启后可复用已校验安装包；清理更新缓存保留其他数据',async t=>{
  const f=await fixture(t);await downloaded(f);await f.updates.close();
  const next=new Updates(f.store,{current,mirrorPublicKey:keys.publicKey,mirror:false,platform:'win32-x64',fetcher:f.fetcher});t.after(()=>next.close());
  await next.check();assert.equal(next.status,'ready');await fs.writeFile(path.join(f.root,'user-video.flv'),'keep');
  await next.clearCache();assert.equal(next.snapshot().hasCache,false);assert.equal(await fs.readFile(path.join(f.root,'user-video.flv'),'utf8'),'keep');
});
test('已安装相同修订不提醒，历史下载缓存仍可手动清理',async t=>{
  const f=await fixture(t,{current:{...current,revision:3}});await f.updates.check();assert.equal(f.updates.status,'current');assert.equal(f.updates.candidate,null);
});
test('安装路径仅通过授权桌面通道提供；Web 更新接口不接受路径或任意 URL',async t=>{
  const next=packageInfo.version.split('-')[0].split('.').map(Number);next[2]++;
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-update-api-'));const p=publication('win32-x64',1,next.join('.'));
  const app=await createApp({data:root,port:0,noRecorder:true,preparation:false,compact:false,updateOptions:{mirrorPublicKey:keys.publicKey,mirror:false,platform:'win32-x64',fetcher:async url=>url.includes('api.github.com')?Response.json(p.release):new Response(url.endsWith('caibao-update.json')?p.manifestBytes:p.bytes)}});
  app.ingestor.stop();t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});});
  const post=(route,body={},headers={})=>fetch(app.runtime.origin+route,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  assert.equal((await post('/internal/desktop',{action:'prepareUpdate'})).status,403);
  await post('/api/updates/check');const state=await(await fetch(app.runtime.origin+'/api/state')).json();
  assert.equal(state.updates.current.version,packageInfo.version);assert.equal(state.updates.current.revision,packageInfo.buildRevision||1);
  assert.equal((await post('/api/updates/download',{key:'wrong',url:'http://localhost/test'})).status,400);
  assert.equal((await post('/api/updates/download',{key:state.updates.candidate.key})).status,202);await app.updates.downloadTask;
  const response=await post('/internal/desktop',{action:'prepareUpdate'},{'X-Caibo-Instance':app.runtime.token});assert.equal(response.status,200);
  const result=await response.json();assert.equal(await fs.realpath(path.dirname(result.updatePath)),await fs.realpath(path.join(root,'updates')));
});

test('下载无进展会结束并清理临时文件；启动恢复只清理已登记的临时文件',async t=>{
  const f=await fixture(t,{idleMs:20});
  f.updates.fetcher=async(url,init)=>url.endsWith('.exe')?new Response(new ReadableStream({start(controller){init.signal.addEventListener('abort',()=>controller.error(init.signal.reason),{once:true});}})):f.fetcher(url,init);
  const keepAlive=setTimeout(()=>{},1000);try{await downloaded(f);}finally{clearTimeout(keepAlive);}
  assert.match(f.updates.error,/超时/);assert.deepEqual(await fs.readdir(f.updates.root),[]);
  const owned='12345678-1234-1234-1234-123456789012.part';
  await fs.writeFile(path.join(f.updates.root,owned),'partial');await fs.writeFile(path.join(f.updates.root,'unrelated.part'),'keep');
  const stat=await fs.stat(path.join(f.updates.root,owned),{bigint:true});
  f.store.setting('update-partial',{name:owned,identity:[stat.dev,stat.ino,stat.birthtimeNs].join('/')});await f.updates.recover();
  assert.deepEqual(await fs.readdir(f.updates.root),['unrelated.part']);assert.equal(f.store.setting('update-partial'),null);
  await fs.writeFile(path.join(f.updates.root,owned),'legacy path only');
  f.store.setting('update-partial',owned);await f.updates.recover();
  assert.equal(await fs.readFile(path.join(f.updates.root,owned),'utf8'),'legacy path only');
});

function nativeReleaseEvidence(version, buildRevision, sourceRevision) {
  const windows={version,buildRevision,sourceRevision,assets:{}};
  windows.previousUpgrade={version:'0.1.5',buildRevision:1,changedFiles:5,verifiedFiles:100};
  for(const key of ['nodeTests','coreTests','coreLifecycle','portableZip','portable7z','installerUpgradeUninstall','nativeDesktopUI','packagedRecoveryReplay'])windows[key]='passed';
  const mac={version,buildRevision,applicationSourceRevision:sourceRevision,releaseRevision:sourceRevision,
    nodeTests:{passed:1,failed:0,sourceRevision},coreTests:{passed:1,failed:0,sourceRevision},localChecks:{},assets:{}};
  mac.fullRegression={sourceRevision,editorFiles:4,coreProject:'BililiveRecorder.Core.UnitTests',editorLogSha256:'b'.repeat(64),coreTrxSha256:'c'.repeat(64)};
  for(const key of ['dmgManifest','zipManifest','signatureVerification','runtimeEntitlements','nativeWindowStartupShutdown','packagedSourceAudit'])mac.localChecks[key]='passed';
  const assets=[windows,mac].map((report,i)=>{
    const platform=i?'darwin-arm64':'win32-x64',published=publication(platform,buildRevision,version);
    const asset=published.release.assets[1];
    report.assets[asset.name]={bytes:published.bytes.length,sha256:sha(published.bytes)};
    return asset;
  });
  for(const [name,report] of [['windows-build.json',windows],['macos-build.json',mac]]){
    const bytes=Buffer.from(JSON.stringify(report));
    assets.push({name,state:'uploaded',size:bytes.length,digest:'sha256:'+sha(bytes)});
  }
  return {windows,mac,assets};
}

test('发布清单要求两端版本、修订、源码和真实验证结果一致',async()=>{
  const {createUpdateManifest}=await import('../scripts/create-update-manifest.mjs');
  const sourceRevision='a'.repeat(40),{windows:w,mac:m,assets}=nativeReleaseEvidence('0.1.6',2,sourceRevision);
  const r={...publication().release,target_commitish:sourceRevision,assets};
  const manifest=createUpdateManifest(r,w,m,['测试修订']);assert.equal(manifest.revision,2);assert.equal(Object.keys(manifest.platforms).length,2);
  const [windows,mac]=structuredClone([w,m]);
  windows.recorderEngine='caibo';
  assert.throws(()=>createUpdateManifest(r,windows,mac,['测试修订']),/engine mismatch/);
  mac.recorderEngine='caibo';
  assert.throws(()=>createUpdateManifest(r,windows,mac,['测试修订']),/Windows.*packagedCapture/);
  windows.packagedCapture='passed';
  assert.throws(()=>createUpdateManifest(r,windows,mac,['测试修订']),/Mac.*packagedCapture/);
  mac.localChecks.packagedCapture='passed';
  assert.equal(createUpdateManifest(r,windows,mac,['测试修订']).revision,2);
  const betaVersion='0.4.2-beta.1';
  const {windows:betaWindows,mac:betaMac,assets:betaAssets}=nativeReleaseEvidence(betaVersion,1,sourceRevision);
  const betaRelease={...r,tag_name:'v'+betaVersion,prerelease:true,assets:betaAssets};
  assert.equal(createUpdateManifest(betaRelease,betaWindows,betaMac,['测试版本']).platforms['win32-x64'].name,packageName(betaVersion,'win32-x64'));
  assert.throws(()=>createUpdateManifest({...betaRelease,prerelease:false},betaWindows,betaMac,['测试版本']),/prerelease flag/);
  for(const mutate of [x=>x[1].buildRevision++,x=>x[2].applicationSourceRevision='b'.repeat(40),x=>x[1].portable7z='failed',
    x=>x[1].nativeDesktopUI='failed',x=>delete x[1].packagedRecoveryReplay,x=>delete x[2].nodeTests.passed,
    x=>x[2].nodeTests.sourceRevision='b'.repeat(40),x=>x[2].coreTests.failed=1,x=>x[2].coreTests.sourceRevision='b'.repeat(40),x=>delete x[2].coreTests.sourceRevision,
    x=>delete x[2].fullRegression,x=>delete x[1].previousUpgrade,x=>x[1].previousUpgrade.changedFiles=0,
    x=>x[2].localChecks.nativeWindowStartupShutdown='failed',x=>delete x[2].localChecks.packagedSourceAudit,
    x=>x[0].assets[0].digest='sha256:'+'d'.repeat(64),x=>x[0].assets[1].size++,x=>delete x[1].assets,x=>delete x[2].assets,
    x=>x[0].assets[0].digest=null,x=>x[0].assets.push(x[0].assets[0])]){
    const values=structuredClone([r,w,m,['测试修订']]);mutate(values);assert.throws(()=>createUpdateManifest(...values));
  }
});

test('Mac 单平台测试版绑定原生验证和 Mac 安装包，正式版仍需双端',async()=>{
  const {createUpdateManifest}=await import('../scripts/create-update-manifest.mjs');
  const version='0.4.13',sourceRevision='a'.repeat(40),name=packageName(version,'darwin-arm64');
  const {mac,assets}=nativeReleaseEvidence(version,1,sourceRevision);
  mac.buildId='0.4.13-r1';
  mac.localChecks.betaPowerTestBundle='passed';
  const release={tag_name:'v0.4.13-beta.1',target_commitish:sourceRevision,prerelease:true,
    assets:[assets.find(asset=>asset.name===name),assets.find(asset=>asset.name==='macos-build.json')]};
  const manifest=createUpdateManifest(release,null,mac,['Mac 合盖试验']);
  assert.deepEqual(Object.keys(manifest.platforms),['darwin-arm64']);
  assert.deepEqual(Object.keys(manifest.reports),['macos-build.json']);
  assert.throws(()=>createUpdateManifest({...release,prerelease:false},null,mac,['正式版']),/only for a Mac preview/);
  assert.throws(()=>createUpdateManifest({...release,assets},null,mac,['Mac 合盖试验']),/contains a Windows build/);
  delete mac.localChecks.betaPowerTestBundle;
  assert.throws(()=>createUpdateManifest(release,null,mac,['Mac 合盖试验']),/betaPowerTestBundle/);
});

async function prereleaseFixture(t,platform){
  const f=await fixture(t);
  let stable=publication(platform,1,'0.4.1'), now=200000;
  const betas=['0.4.2-beta.10','0.4.2-beta.2','0.4.3-beta.1'].map(version=>publication(platform,1,version));
  betas[2].release.draft=true;
  const calls=[], api='https://api.github.com/repos/'+UPDATE_REPOSITORY+'/releases';
  const fetcher=async(url)=>{
    calls.push(url);
    if(url===api+'/latest')return Response.json(stable.release);
    if(url===api+'?per_page=30')return Response.json([betas[1].release,stable.release,betas[2].release,betas[0].release]);
    for(const item of [stable,...betas]){
      if(url===item.release.assets[0].browser_download_url)return new Response(item.manifestBytes);
      if(url===item.release.assets[1].browser_download_url)return new Response(item.bytes);
    }
    assert.fail('Unexpected update request: '+url);
  };
  const start=(version,store=f.store)=>{
    const updater=new Updates(store,{current:{version},platform,fetcher,mirror:false,mirrorPublicKey:keys.publicKey,now:()=>now});
    t.after(()=>updater.close());
    return updater;
  };
  return {...f,betas,calls,start,advance:()=>{now+=61000;},publishStable:()=>{stable=publication(platform,1,'0.4.2');}};
}

test('Windows and Mac only discover beta after local opt-in and can download and verify the succeeding stable build',async t=>{
  for(const platform of ['win32-x64','darwin-arm64']){
    const f=await prereleaseFixture(t,platform);
    const ordinary=f.start('0.4.0');
    assert.equal((await ordinary.check()).candidate.version,'0.4.1');
    assert.equal(ordinary.snapshot().betaEnabled,false);
    assert.ok(!f.calls.some(url=>url.includes('?per_page=')||url.includes('-beta.')));
    await ordinary.close();

    const installed=f.start('0.4.1');
    const beta=await installed.setBetaEnabled(true);
    assert.equal(beta.candidate.version,'0.4.2-beta.10');
    assert.equal(beta.candidate.name,packageName('0.4.2-beta.10',platform));
    assert.equal(beta.candidate.prerelease,true);
    installed.download(beta.candidate.key);
    await installed.downloadTask;
    assert.deepEqual(await fs.readFile(await installed.installPath()),f.betas[0].bytes);
    await installed.close();

    const restarted=f.start('0.4.2-beta.10');
    assert.equal(restarted.snapshot().betaEnabled,true);
    assert.equal((await restarted.check()).candidate,null);
    f.publishStable();f.advance();
    const stable=await restarted.check();
    assert.equal(stable.candidate.version,'0.4.2');
    assert.equal(stable.candidate.prerelease,false);
    restarted.download(stable.candidate.key);
    await restarted.downloadTask;
    assert.equal(path.basename(await restarted.installPath()),packageName('0.4.2',platform));
    await restarted.close();
    assert.equal((await f.start('0.4.2').check()).candidate,null);
  }
});

test('disabling test updates removes a prepared beta from the installation path and keeps the setting off after restart',async t=>{
  const f=await prereleaseFixture(t,'win32-x64'),u=f.start('0.4.1');
  const beta=await u.setBetaEnabled(true);
  u.download(beta.candidate.key,true);
  await u.downloadTask;
  assert.equal(u.snapshot().autoInstall,true);
  const off=await u.setBetaEnabled(false);
  assert.equal(off.candidate,null);
  assert.equal(off.autoInstall,false);
  assert.equal(f.store.setting('update-auto-install'),null);
  assert.throws(()=>u.download(beta.candidate.key),/更新信息已变化/);
  await assert.rejects(u.installPath(),/请先下载/);
  const restarted=f.start('0.4.2-beta.10');
  assert.equal(restarted.snapshot().betaEnabled,false);
  assert.equal((await restarted.check()).candidate,null);
});

test('opting out before the first check clears a pending beta saved by a previous process',async t=>{
  const f=await prereleaseFixture(t,'darwin-arm64');
  f.store.setting('update-beta-enabled',true);
  f.store.setting('update-auto-install','0.4.2-beta.10');
  const u=f.start('0.4.1');
  await u.setBetaEnabled(false);
  assert.equal(f.store.setting('update-auto-install'),null);
  assert.ok(!f.calls.some(url=>url.includes('?per_page=')||url.includes('-beta.')));
});

test('a beta package cannot be offered by the formal update feed or with a mismatched prerelease flag',()=>{
  const {release,manifest}=publication('win32-x64',1,'0.4.2-beta.1');
  assert.throws(()=>validateUpdate(release,manifest,{version:'0.4.1'},'win32-x64'),/更新渠道/);
  assert.throws(()=>validateUpdate({...release,prerelease:false},manifest,{version:'0.4.1'},'win32-x64',{beta:true}),/更新渠道/);
});

test('转正清单接受相同安装包，任一平台重新打包都拒绝',async()=>{
  const {createUpdateManifest}=await import('../scripts/create-update-manifest.mjs');
  const version='0.4.4',revision=2,buildId='0.4.4-r2',sourceRevision='a'.repeat(40);
  const {windows,mac,assets}=nativeReleaseEvidence(version,revision,sourceRevision);
  windows.buildId=mac.buildId=buildId;
  const release={tag_name:'v0.4.4-beta.2',prerelease:true,target_commitish:sourceRevision,assets};
  const preview=createUpdateManifest(release,windows,mac,['测试']);
  const stable={...release,tag_name:'v0.4.4',prerelease:false};
  assert.equal(createUpdateManifest(stable,windows,mac,['正式'],preview).channel,'stable');
  const replaced=structuredClone(stable);
  replaced.assets[1].digest='sha256:'+'f'.repeat(64);
  assert.throws(()=>createUpdateManifest(replaced,windows,mac,['正式'],preview),/Installer differs/);
  const otherMac=structuredClone(mac);
  otherMac.assets[assets[1].name].sha256='f'.repeat(64);
  assert.throws(()=>createUpdateManifest(replaced,windows,otherMac,['正式'],preview),/Promotion changed/);
  const oldWindows={...windows};delete oldWindows.assets;delete oldWindows.packagedRecoveryReplay;
  const oldMac=structuredClone(mac);delete oldMac.coreTests.sourceRevision;
  const oldPreview={...preview};delete oldPreview.reports;
  const oldRelease={...release,draft:false};
  assert.equal(createUpdateManifest(stable,oldWindows,oldMac,['正式'],oldPreview,oldRelease).buildId,buildId);
  assert.throws(()=>createUpdateManifest(stable,oldWindows,oldMac,['正式'],oldPreview),/original signed preview/);
  const changedReport=structuredClone(stable);changedReport.assets[3].size++;
  assert.throws(()=>createUpdateManifest(changedReport,oldWindows,oldMac,['正式'],oldPreview,oldRelease),/changed the native build report/);
  assert.throws(()=>createUpdateManifest(changedReport,windows,mac,['正式'],preview),/changed the native build report/);
  const wrongWindows=structuredClone(stable);wrongWindows.assets[0].size++;
  assert.throws(()=>createUpdateManifest(wrongWindows,oldWindows,mac,['正式'],oldPreview,oldRelease),/Promotion changed/);
  assert.throws(()=>createUpdateManifest(stable,oldWindows,mac,['正式']),/packagedRecoveryReplay/);
  assert.throws(()=>createUpdateManifest(stable,{...oldWindows,packagedRecoveryReplay:'failed'},mac,['正式'],preview),/packagedRecoveryReplay/);
});

test('签名前重新生成并比较待签清单，拒绝在两步之间更换安装包或来源', async()=>{
  const {createUpdateManifest}=await import('../scripts/create-update-manifest.mjs');
  const {verifyManifestForSigning}=await import('../scripts/create-caibao-update.mjs');
  const sourceRevision='a'.repeat(40),{windows,mac,assets}=nativeReleaseEvidence('0.4.11',4,sourceRevision);
  windows.buildId=mac.buildId='0.4.11-r4';
  const release={target_commitish:sourceRevision,tag_name:'v0.4.11',prerelease:false,assets};
  const evidence={release,windows,mac},notes=['正式测试'];
  const good=createUpdateManifest(release,windows,mac,notes);
  verifyManifestForSigning(good,evidence,notes);
  for(const change of [m=>m.platforms['darwin-arm64'].sha256='c'.repeat(64),m=>m.sourceRevision='b'.repeat(40),m=>m.notes=[]]){
    const manifest=structuredClone(good);change(manifest);
    assert.throws(()=>verifyManifestForSigning(manifest,evidence,notes),/differs from the verified release/);
  }
  windows.nativeDesktopUI='failed';
  assert.throws(()=>verifyManifestForSigning(good,evidence,notes),/nativeDesktopUI/);
});

test('双端测试版的 Mac 清单沿用经校验的版本、源码和 Mac 安装包', async()=>{
  const {createUpdateManifest}=await import('../scripts/create-update-manifest.mjs');
  const {macBetaUpdateView,verifyManifestForSigning}=await import('../scripts/create-caibao-update.mjs');
  const sourceRevision='a'.repeat(40),{windows,mac,assets}=nativeReleaseEvidence('0.4.13',5,sourceRevision);
  windows.buildId=mac.buildId='0.4.13-r5';
  const release={target_commitish:sourceRevision,tag_name:'v0.4.13-beta.5',prerelease:true,assets};
  const notes=['双端测试'],manifest=createUpdateManifest(release,windows,mac,notes);
  verifyManifestForSigning(manifest,{release,windows,mac},notes);
  const view=macBetaUpdateView(manifest);
  assert.equal(view.buildId,manifest.buildId);
  assert.equal(view.sourceRevision,sourceRevision);
  assert.deepEqual(view.platforms,{'darwin-arm64':manifest.platforms['darwin-arm64']});
  assert.deepEqual(view.reports,{'macos-build.json':manifest.reports['macos-build.json']});
  assert.throws(()=>macBetaUpdateView({...manifest,channel:'stable'}),/joint beta/);
});

test('发布入口使用已上传两份原生报告的原始字节，拒绝另一份抽样报告', async t=>{
  const {readReleaseReports}=await import('../scripts/create-update-manifest.mjs');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-release-reports-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const {windows,mac,assets}=nativeReleaseEvidence('0.4.11',4,'a'.repeat(40));
  const releaseFile=path.join(dir,'release.json'),winFile=path.join(dir,'windows-build.json'),macFile=path.join(dir,'macos-build.json');
  const winBytes=Buffer.from('\uFEFF'+JSON.stringify(windows)+'\r\n');
  Object.assign(assets.find(a=>a.name==='windows-build.json'),{size:winBytes.length,digest:'sha256:'+sha(winBytes)});
  await Promise.all([fs.writeFile(winFile,winBytes),fs.writeFile(macFile,JSON.stringify(mac)),fs.writeFile(releaseFile,JSON.stringify({assets}))]);
  assert.deepEqual((await readReleaseReports(releaseFile,winFile,macFile)).mac,mac);
  const sample={...mac};delete sample.fullRegression;
  await fs.writeFile(macFile,JSON.stringify(sample));
  await assert.rejects(readReleaseReports(releaseFile,winFile,macFile),/differs from the uploaded file: macos-build/);
  await fs.writeFile(macFile,JSON.stringify(mac));await fs.writeFile(winFile,JSON.stringify(windows));
  await assert.rejects(readReleaseReports(releaseFile,winFile,macFile),/differs from the uploaded file: windows-build/);
});

test('从目录别名运行发布工具也会执行入口并报告缺少参数', async t=>{
  const {spawnSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-release-cli-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const alias=path.join(dir,'scripts');
  await fs.symlink(fileURLToPath(new URL('../scripts/',import.meta.url)),alias,process.platform==='win32'?'junction':'dir');
  for(const script of ['create-update-manifest.mjs','create-caibao-update.mjs']){
    const result=spawnSync(process.execPath,[path.join(alias,script)],{encoding:'utf8'});
    assert.equal(result.status,1);assert.match(result.stderr,/Usage:/);
  }
});

test('disabling during a beta check discards a response that arrives after the channel changes',async t=>{
  const f=await prereleaseFixture(t,'darwin-arm64'),u=f.start('0.4.1');
  const original=u.fetcher;
  let started,release;
  const checking=new Promise(resolve=>{started=resolve;});
  u.fetcher=async(url,init)=>{
    if(url.includes('?per_page=')){started();await new Promise(resolve=>{release=resolve;});}
    return original(url,init);
  };
  const enable=u.setBetaEnabled(true);
  await checking;
  const disable=u.setBetaEnabled(false);
  release();
  await enable;
  assert.equal((await disable).candidate,null);
  assert.equal(u.snapshot().betaEnabled,false);
});

test('idle update collection preserves installed, rollback, active and unknown downloads across restart',async t=>{
  let busy=true;
  const f=await fixture(t,{current:{version:'0.4.10',revision:3,buildId:'0.4.10-r3'},activity:()=>({updateBusy:busy})});
  await fs.mkdir(f.updates.root);
  async function legacy(version,fill,size){
    const data=Buffer.alloc(size,fill),name=packageName(version,'win32-x64');
    await fs.writeFile(path.join(f.updates.root,name),data);
    return {key:version,version,revision:1,name,sha256:sha(data)};
  }
  const obsolete=await legacy('0.3.0',1,4*1024*1024),rollback=await legacy('0.4.8',2,4096);
  for(const receipt of [obsolete,rollback]){
    const file=path.join(f.updates.root,receipt.name);
    receipt.identity=fingerprint(await fs.stat(file,{bigint:true}));
    const earlier=new Date('2020-01-01T00:00:00Z');
    await fs.utimes(file,earlier,earlier);
  }
  const missing=await legacy('0.4.9',3,100),currentPkg=await legacy('0.4.10',4,146),future=await legacy('0.4.11',5,150);
  Object.assign(currentPkg,{revision:3,buildId:'0.4.10-r3'});
  await fs.unlink(path.join(f.updates.root,missing.name));
  const replaced=await legacy('0.2.0',6,100);await fs.writeFile(path.join(f.updates.root,replaced.name),Buffer.alloc(100,7));
  const linked=await legacy('0.2.1',8,100);await fs.link(path.join(f.updates.root,linked.name),path.join(f.root,'external-link'));
  const unknown=await legacy('0.1.2',9,201);
  f.store.setting('update-retired-downloads',[obsolete,linked,replaced,rollback,missing,currentPkg]);
  f.store.setting('update-download',future);
  const exists=async row=>!!await fs.stat(path.join(f.updates.root,row.name)).catch(()=>null);
  await f.updates.cleanupRetiredDownloads();assert.ok(await exists(obsolete));
  busy=false;f.store.setting('update-application',{ticket:'active'});
  await f.updates.cleanupRetiredDownloads();assert.ok(await exists(obsolete));f.store.setting('update-application',null);
  const other=new Updates(f.store,{current:f.updates.current,platform:'win32-x64'});t.after(()=>other.close());
  await other.cleanupRetiredDownloads();assert.equal(await exists(obsolete),false);
  for(const protectedFile of [replaced,linked,rollback,currentPkg,future,unknown])assert.ok(await exists(protectedFile),protectedFile.name);
  const history=f.store.setting('update-retired-downloads');
  assert.equal(history.some(row=>row.version===obsolete.version||row.version===missing.version),false);
  assert.ok(history.some(row=>row.version===replaced.version));
});

test('manual cleanup rechecks the registered Windows installer after its timestamps change',async t=>{
  const f=await fixture(t);
  await downloaded(f);
  const file=f.updates.ready.file, original=await fs.readFile(file);
  const registered=f.store.setting('update-download');
  await f.updates.close();
  const restarted=new Updates(f.store,{current:f.updates.current,platform:'win32-x64'});
  t.after(()=>restarted.close());

  await fs.writeFile(file,Buffer.alloc(original.length,0));
  await assert.rejects(restarted.clearCache(),/已变化/);
  assert.deepEqual(f.store.setting('update-download'),registered);
  assert.deepEqual(await fs.readFile(file),Buffer.alloc(original.length,0));

  await fs.writeFile(file,original);
  const earlier=new Date('2020-01-01T00:00:00Z');
  await fs.utimes(file,earlier,earlier);
  assert.equal((await restarted.clearCache()).hasCache,false);
  await assert.rejects(fs.stat(file),{code:'ENOENT'});
  assert.equal((await restarted.clearCache()).hasCache,false);
});

test('same-name revisions and same-name unowned files survive a verified download; changed cached files survive manual clear',async t=>{
  const f=await fixture(t);
  await fs.mkdir(f.updates.root);
  const collision=path.join(f.updates.root,f.published.name);
  await fs.writeFile(collision,'unowned file');
  await downloaded(f);
  const first=f.store.setting('update-download'),firstFile=f.updates.ready.file;
  assert.ok(first.folder&&first.identity);assert.equal(await fs.readFile(collision,'utf8'),'unowned file');
  assert.equal(await f.updates.installPath(),firstFile);
  f.published=Object.assign(f.published,publication('win32-x64',4));
  f.updates.lastAttempt=undefined;await downloaded(f);
  const second=f.store.setting('update-download');
  assert.notEqual(second.folder,first.folder);assert.deepEqual(await fs.readFile(firstFile),f.published.bytes);
  assert.deepEqual(f.store.setting('update-retired-downloads'),[first]);
  await fs.rename(f.updates.ready.file,f.updates.ready.file+'.saved');
  await fs.writeFile(f.updates.ready.file,f.published.bytes);
  await assert.rejects(f.updates.clearCache(),/已变化/);
  assert.deepEqual(await fs.readFile(f.updates.ready.file),f.published.bytes);
  assert.ok(f.store.setting('update-download'));
});

test('a crash after verified download publication restores its registration; rejected same-path replacement remains untouched',async t=>{
  const f=await fixture(t);
  const original=f.updates.registerDownload;
  f.updates.registerDownload=()=>{throw new Error('simulated interrupted DB publication');};
  await downloaded(f);assert.equal(f.updates.ready,null);const pending=f.store.setting('update-publishing');assert.ok(pending);
  f.updates.registerDownload=original;await f.updates.recover();assert.equal(f.store.setting('update-publishing'),null);
  assert.equal(f.store.setting('update-download').sha256,f.published.release.assets[1].digest.slice(7));
  const file=path.join(f.updates.root,f.published.name);
  await fs.rename(file,file+'.old');await fs.writeFile(file,f.published.bytes);
  f.store.setting('update-publishing',pending);f.store.setting('update-download',null);await f.updates.recover();
  assert.equal(f.store.setting('update-download'),null);assert.deepEqual(await fs.readFile(file),f.published.bytes);
});

test('a replacement partial during a download cannot become the published package or be deleted',async t=>{
  const f=await fixture(t);let moved;
  f.updates.fetcher=async(url,init)=>{
    if(!url.endsWith('.exe'))return f.fetcher(url,init);
    const data=f.published.bytes;
    return {ok:true,status:200,headers:new Headers(),body:(async function*(){
      yield data.subarray(0,4);
      const partial=f.store.setting('update-partial');
      moved=path.join(f.updates.root,partial.name);
      await fs.rename(moved,moved+'.other');
      await fs.writeFile(moved,'replaced file');
      yield data.subarray(4);
    })()};
  };
  await downloaded(f);
  assert.equal(f.updates.ready,null);assert.match(f.updates.error,/临时文件已变化/);
  assert.equal(await fs.readFile(moved,'utf8'),'replaced file');
  await f.updates.recover();assert.equal(await fs.readFile(moved,'utf8'),'replaced file');
});

test('a locked failed download retains its own receipt through the next download and idle retry',async t=>{
  const f=await fixture(t),unlink=fs.unlink.bind(fs);
  let lockedFile,locked=true;
  const wrapped=t.mock.method(fs,'unlink',async file=>{
    if(locked&&file===lockedFile)throw Object.assign(new Error('sharing violation'),{code:'EPERM'});
    return unlink(file);
  });
  f.updates.fetcher=async(url,init)=>{
    if(!url.endsWith('.exe'))return f.fetcher(url,init);
    return {ok:true,status:200,headers:new Headers(),body:(async function*(){
      const partial=f.store.setting('update-partial');
      lockedFile=path.join(f.updates.root,partial.name);
      yield Buffer.alloc(2);
    })()};
  };
  await downloaded(f);assert.match(f.updates.error,/校验失败/);
  assert.equal(await fs.readFile(lockedFile).then(b=>b.length),2);
  f.updates.fetcher=f.fetcher;await downloaded(f);assert.ok(f.updates.ready);
  assert.equal(f.store.setting('update-retired-partials').length,1);
  await f.updates.cleanupRetiredDownloads();assert.equal(await fs.readFile(lockedFile).then(b=>b.length),2);
  locked=false;wrapped.mock.restore();await f.updates.cleanupRetiredDownloads();
  await assert.rejects(fs.stat(lockedFile),{code:'ENOENT'});assert.deepEqual(f.store.setting('update-retired-partials'),[]);
  assert.deepEqual(await fs.readFile(f.updates.ready.file),f.published.bytes);
});

test('idle cleanup releases the last failed partial after its Windows lock clears without another download',async t=>{
  const f=await fixture(t);
  const unlink=fs.unlink.bind(fs);
  const lock=t.mock.method(fs,'unlink',async file=>{
    if(file.endsWith('.part'))throw Object.assign(new Error('sharing violation'),{code:'EPERM'});
    return unlink(file);
  });
  f.updates.fetcher=(url,init)=>url.endsWith('.exe')?new Response('incomplete'):f.fetcher(url,init);
  await downloaded(f);
  await f.updates.cleanupRetiredDownloads();
  const receipt=f.store.setting('update-partial');
  const file=path.join(f.updates.root,receipt.name);
  assert.equal(await fs.readFile(file,'utf8'),'incomplete');
  const sibling=path.join(f.updates.root,'unregistered.part');
  await fs.writeFile(sibling,'user data');
  lock.mock.restore();
  await f.updates.cleanupRetiredDownloads();
  await assert.rejects(fs.stat(file),{code:'ENOENT'});
  assert.equal(f.store.setting('update-partial'),null);
  assert.equal(await fs.readFile(sibling,'utf8'),'user data');
});
