import { ui } from '../shared/ui-copy.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { Store } from '../server/store.js';
import { Updates, CAIBAO_UPDATE_URL, CAIBAO_BETA_UPDATE_URL, CAIBAO_MAC_BETA_UPDATE_URL, UPDATE_REPOSITORY, packageName, caibaoFetch, validateMirrorUpdate } from '../server/updates.js';
import { UPDATE_KEY_ID } from '../server/update-trust.js';

const keys = generateKeyPairSync('ed25519');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const current = { version: '0.2.2' };
const signed = manifest => {
  const data = Buffer.from(JSON.stringify(manifest));
  return { schema: 1, keyId: UPDATE_KEY_ID, data: data.toString('base64'), signature: sign(null, data, keys.privateKey).toString('base64') };
};
test('签名 Mac 测试清单供 Mac 使用，Windows 保持当前版本',()=>{
  const version='0.4.13',name=packageName(version,'darwin-arm64');
  const manifest={schema:1,version,revision:1,buildId:'0.4.13-r1',channel:'beta',notes:['合盖守播试验'],
    platforms:{'darwin-arm64':{name,size:42,sha256:'a'.repeat(64)}}};
  const installed={version:'0.4.12',revision:6,buildId:'0.4.12-r6'};
  const mac=validateMirrorUpdate(signed(manifest),installed,'darwin-arm64',keys.publicKey,{beta:true});
  assert.equal(mac.name,name);
  assert.equal(mac.fallbackUrl,`https://github.com/${UPDATE_REPOSITORY}/releases/download/v0.4.13-beta.1/${name}`);
  assert.equal(validateMirrorUpdate(signed(manifest),installed,'win32-x64',keys.publicKey,{beta:true}),null);
  assert.throws(()=>validateMirrorUpdate(signed({...manifest,channel:'stable'}),installed,'darwin-arm64',keys.publicKey));
});
async function fixture(t, platform = 'win32-x64', installed = current) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'caibo-channels-'));
  const store = new Store(root), calls = [], modes = {};
  const payloads = new Map(['win32-x64', 'darwin-arm64'].map(id => [packageName('0.2.3', id), Buffer.from(`verified ${id} package`)]));
  const manifest = { schema: 1, version: '0.2.3', revision: 1, notes: ['双渠道更新'], platforms: Object.fromEntries([...payloads].map(([name, bytes], index) => [['win32-x64', 'darwin-arm64'][index], { name, size: bytes.length, sha256: digest(bytes) }])) };
  const manifestBytes = Buffer.from(JSON.stringify(signed(manifest)));
  const assets = new Map([['caibao-update.json', manifestBytes], ...payloads]);
  const release = { tag_name: 'v0.2.3', draft: false, prerelease: false, assets: [...assets].map(([name, bytes]) => ({ name, size: bytes.length, state: 'uploaded', digest: `sha256:${digest(bytes)}`, browser_download_url: `https://github.com/${UPDATE_REPOSITORY}/releases/download/v0.2.3/${name}` })) };
  const stall = signal => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  const fetcher = async (url, { signal } = {}) => {
    calls.push(url);
    if (url === CAIBAO_UPDATE_URL) {
      if (modes.check === 'timeout') return stall(signal);
      if (modes.check === 'offline') throw new Error('primary unavailable');
      const envelope = signed(manifest);
      if (modes.check === 'tampered') envelope.signature = Buffer.alloc(64).toString('base64');
      return Response.json(envelope);
    }
    if (url.startsWith('https://download.caibao.media/')) {
      if (modes.download === 'offline') throw new Error('primary unavailable');
      if (modes.download === 'timeout') return stall(signal);
      if (modes.download === 'stream') return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1])); signal.addEventListener('abort', () => controller.error(signal.reason), { once: true }); } }));
      return new Response(null, { status: 302, headers: { location: url.replace('download.caibao.media', 'caibao-releases-1393257344.cos.ap-singapore.myqcloud.com') } });
    }
    const name = new URL(url).pathname.split('/').at(-1);
    if (url.includes('.myqcloud.com/')) return new Response(modes.download === 'corrupt' ? Buffer.alloc(payloads.get(name).length) : payloads.get(name));
    if (url.startsWith('https://api.github.com/')) return modes.github === 'limited' ? new Response(null, { status: 429, headers: { 'retry-after': '3600' } }) : modes.github === 'offline' ? new Response(null, { status: 503 }) : Response.json(release);
    if (url.startsWith('https://github.com/')) return new Response(modes.github === 'corrupt' && name !== 'caibao-update.json' ? Buffer.alloc(payloads.get(name).length) : assets.get(name));
    throw new Error('Unexpected request: ' + url);
  };
  let now = 200000;
  const updates = new Updates(store, { current:installed, platform, fetcher, mirrorPublicKey: keys.publicKey, mirrorTimeoutMs: 100, idleMs: 100, now: () => now });
  const keepAlive = setInterval(() => {}, 1000);
  t.after(async () => { clearInterval(keepAlive); await updates.close(); store.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { updates, calls, modes, manifest, payloads, advance: ms => { now += ms; } };
}
async function download(f) { await f.updates.check(); f.updates.download(f.updates.candidate.key, true); await f.updates.downloadTask; }

test('两端优先使用签名自有源，下载通过固定 COS 跳转，不联系 GitHub', async t => {
  for (const platform of ['win32-x64', 'darwin-arm64']) {
    const f = await fixture(t, platform); await download(f);
    assert.equal(f.updates.status, 'ready');
    assert.deepEqual(await fs.readFile(await f.updates.installPath()), f.payloads.get(packageName('0.2.3', platform)));
    assert.equal(f.calls[0], CAIBAO_UPDATE_URL);
    assert.ok(f.calls.every(url => !url.includes('github.com')));
    assert.equal(f.updates.snapshot().autoInstall, true);
    assert.equal(f.updates.snapshot().candidate.fallbackUrl, undefined);
  }
});

test('同一构建转正只刷新签名清单，两端都不下载或安装', async t => {
  for (const platform of ['win32-x64', 'darwin-arm64']) {
    const installed = { version:'0.2.3',revision:2,buildId:'0.2.3-r2' };
    const f = await fixture(t,platform,installed);
    const preview = { ...f.manifest,...installed,channel:'beta' };
    let stable = { ...f.manifest,version:'0.2.2',platforms:Object.fromEntries(
      Object.entries(f.manifest.platforms).map(([id,item])=>[id,{...item,name:packageName('0.2.2',id)}]),
    ) };
    const betaUrl=platform==='darwin-arm64'?CAIBAO_MAC_BETA_UPDATE_URL:CAIBAO_BETA_UPDATE_URL;
    f.updates.fetcher = async url => {
      f.calls.push(url);
      assert.ok([CAIBAO_UPDATE_URL,betaUrl].includes(url));
      return Response.json(signed(url===CAIBAO_UPDATE_URL?stable:
        platform==='darwin-arm64'?{...preview,platforms:{[platform]:preview.platforms[platform]}}:preview));
    };
    await f.updates.check();
    assert.deepEqual(f.calls,[CAIBAO_UPDATE_URL]);
    const beta = await f.updates.setBetaEnabled(true);
    assert.equal(beta.current.channel,'beta');
    assert.equal(beta.candidate,null);
    const stableBuild = { ...preview,channel:'stable' };
    stable = structuredClone(stableBuild);
    stable.platforms[platform].sha256='0'.repeat(64);
    f.advance(61000);
    const conflict=await f.updates.check();
    assert.equal(conflict.status,'error');
    assert.equal(conflict.current.channel,'beta');
    stable=stableBuild;
    f.advance(61000);
    const promoted=await f.updates.check();
    assert.equal(promoted.current.channel,'stable');
    assert.equal(promoted.current.buildId,installed.buildId);
    assert.equal(promoted.candidate,null);
    assert.equal(promoted.hasCache,false);
    assert.equal(promoted.betaEnabled,true);
    const restarted=new Updates(f.updates.store,{current:installed,platform});
    assert.equal(restarted.snapshot().current.channel,'stable');
    await restarted.close();
  }
});

test('Mac 官网清单已核对时跳过 GitHub，包括同构建和清单比本地旧',async t=>{
  for(const installedRevision of [1,2,3]){
    const platform='darwin-arm64';
    const installed={version:'0.2.3',revision:installedRevision,buildId:`0.2.3-r${installedRevision}`,channel:'beta'};
    const f=await fixture(t,platform,installed);
    f.updates.retryAt=900000;
    f.updates.fetcher=async url=>{
      f.calls.push(url);
      if(url===CAIBAO_UPDATE_URL)return Response.json(signed(f.manifest));
      assert.equal(url,CAIBAO_MAC_BETA_UPDATE_URL);
      return Response.json(signed({...f.manifest,revision:2,buildId:'0.2.3-r2',channel:'beta',
        platforms:{[platform]:f.manifest.platforms[platform]}}));
    };
    const result=await f.updates.setBetaEnabled(true);
    assert.equal(result.retryAt,0);
    assert.equal(result.status,installedRevision<2?'available':'current');
    assert.equal(result.candidate?.key,installedRevision<2?'0.2.3-r2':undefined);
    assert.deepEqual(f.calls,[CAIBAO_UPDATE_URL,CAIBAO_MAC_BETA_UPDATE_URL]);
  }
});

test('Mac 测试源失败时检查未完成，短时重复检查保留提示，恢复后清除限流',async t=>{
  const installed={version:'0.2.3',revision:1,buildId:'0.2.3-r1',channel:'beta'};
  const f=await fixture(t,'darwin-arm64',installed);
  let available=false;
  f.updates.fetcher=async url=>{
    f.calls.push(url);
    if(url===CAIBAO_UPDATE_URL)return Response.json(signed(f.manifest));
    if(url===CAIBAO_MAC_BETA_UPDATE_URL){
      if(!available)return new Response(null,{status:503});
      return Response.json(signed({...f.manifest,...installed,
        platforms:{'darwin-arm64':f.manifest.platforms['darwin-arm64']}}));
    }
    assert.ok(url.startsWith('https://api.github.com/'));
    return new Response(null,{status:429,headers:{'retry-after':'3600'}});
  };
  const incomplete=await f.updates.setBetaEnabled(true);
  assert.equal(incomplete.status,'incomplete');
  assert.match(incomplete.checkNotice,/暂时无法检查测试版本/);
  assert.ok(incomplete.retryAt);
  assert.equal((await f.updates.check()).checkNotice,incomplete.checkNotice);
  await f.updates.check();
  assert.equal(f.calls.length,3);
  available=true;
  f.advance(61000);
  const recovered=await f.updates.check();
  assert.equal(recovered.status,'current');
  assert.equal(recovered.retryAt,0);
  assert.equal(f.calls.filter(url=>url.startsWith('https://api.github.com/')).length,1);
});

test('两端的测试源未恢复时每小时补查，保留正式版和 GitHub 退避，恢复后回到每日检查', async t => {
  const hour=3600000;
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  for(const platform of ['darwin-arm64','win32-x64']){
    const f=await fixture(t,platform);
    const betaUrl=platform==='darwin-arm64'?CAIBAO_MAC_BETA_UPDATE_URL:CAIBAO_BETA_UPDATE_URL;
    const beta={...f.manifest,revision:2,buildId:'0.2.3-r2',channel:'beta'};
    if(platform==='darwin-arm64')beta.platforms={[platform]:f.manifest.platforms[platform]};
    let online=false;
    f.updates.fetcher=async url=>{
      f.calls.push(url);
      if(url===CAIBAO_UPDATE_URL)return Response.json(signed(f.manifest));
      if(url===betaUrl)return online?Response.json(signed(beta)):new Response(null,{status:503});
      assert.ok(url.startsWith('https://api.github.com/'));
      return new Response(null,{status:429,headers:{'retry-after':'10800'}});
    };
    const tick=async ms=>{f.advance(ms);t.mock.timers.tick(ms);await f.updates.checkTask;};
    f.updates.store.setting('update-beta-enabled',true);
    f.updates.start();
    await tick(5000);
    const partial=f.updates.snapshot();
    assert.equal(partial.status,'available');
    assert.equal(partial.candidate.prerelease,false);
    assert.match(partial.checkNotice,/仍可更新正式版/);
    assert.ok(partial.retryAt);
    assert.equal((await f.updates.check()).checkNotice,partial.checkNotice);
    await tick(hour-5001);
    assert.equal(f.calls.length,3);
    await tick(1);
    assert.equal(f.updates.snapshot().retryAt,partial.retryAt);
    assert.deepEqual(f.calls.slice(3),[CAIBAO_UPDATE_URL,betaUrl]);
    online=true;
    await tick(hour);
    const recovered=f.updates.snapshot();
    assert.equal(recovered.candidate.key,beta.buildId);
    assert.equal(recovered.checkNotice,'');
    assert.equal(recovered.retryAt,0);
    assert.deepEqual(f.calls.slice(5),[CAIBAO_UPDATE_URL,betaUrl]);
    await tick(hour);
    assert.equal(f.calls.length,7);
    await tick(23*hour);
    assert.deepEqual(f.calls.slice(7),[CAIBAO_UPDATE_URL,betaUrl]);
    await f.updates.close();
  }
});

test('关闭自动检查或退出测试通道后，不再为未完成的测试检查补查',async t=>{
  const f=await fixture(t,'win32-x64',{version:'0.2.3',revision:1,buildId:'0.2.3-r1'});
  const stable=f.updates.fetcher;
  f.updates.fetcher=async(url,options)=>{
    if(url===CAIBAO_UPDATE_URL)return stable(url,options);
    f.calls.push(url);return new Response(null,{status:503});
  };
  assert.equal((await f.updates.setBetaEnabled(true)).status,'incomplete');
  f.updates.setEnabled(false);
  f.advance(3600000);await f.updates.autoCheck();
  assert.equal(f.calls.length,3);
  assert.equal((await f.updates.setBetaEnabled(false)).status,'current');
  f.updates.setEnabled(true);
  f.advance(3600000);await f.updates.autoCheck();
  assert.deepEqual(f.calls.slice(3),[CAIBAO_UPDATE_URL]);
});

test('新构建走正常下载，正式版查成功时独立显示测试通道失败', async t => {
  const installed={version:'0.2.3',revision:1,buildId:'0.2.3-r1'};
  const f=await fixture(t,'win32-x64',installed);
  const stable={...f.manifest,...installed,channel:'stable'};
  const preview={...stable,revision:2,buildId:'0.2.3-r2',channel:'beta'};
  let betaAvailable=false;
  const fetcher=f.updates.fetcher;
  f.updates.fetcher=async (url,options)=>{
    if(url===CAIBAO_UPDATE_URL)return Response.json(signed(stable));
    if(url===CAIBAO_BETA_UPDATE_URL){
      if(!betaAvailable)throw Error('mirror unavailable');
      return Response.json(signed(preview));
    }
    if(url.startsWith('https://api.github.com/'))return new Response(null,{status:503});
    return fetcher(url,options);
  };
  const checked=await f.updates.setBetaEnabled(true);
  assert.equal(checked.status,'incomplete');
  assert.equal(checked.current.channel,'stable');
  assert.match(checked.checkNotice,/暂时无法检查测试版本/);
  betaAvailable=true;
  f.advance(61000);
  await download(f);
  assert.equal(f.updates.candidate.key,'0.2.3-r2');
  assert.equal(f.updates.status,'ready');
  assert.ok(f.calls.some(url=>url.includes('/beta/0.2.3-beta.2/BiliLiveEditor-0.2.3-win-x64-setup.exe')));
  await f.updates.setBetaEnabled(false);
  assert.equal(f.updates.snapshot().autoInstall,false);
  assert.equal(f.updates.candidate,null);
});
test('自有源断网或超时时通过有同等签名校验的 GitHub 检查更新', async t => {
  for (const mode of ['offline', 'timeout']) {
    const f = await fixture(t); f.modes.check = mode; await download(f);
    assert.equal(f.updates.status, 'ready');
    assert.ok(f.calls[1].startsWith('https://api.github.com/'));
    assert.ok(!f.calls.some(url => url.startsWith('https://download.caibao.media/')));
  }
});
test('自有源安装包失败、无进展或哈希错误后，备用源仍下载同版本同哈希文件', async t => {
  // Only the primary is stalled. Advance its actual idle timer explicitly
  // so a slow fsync on the runner never times out the healthy second source.
  t.mock.timers.enable({apis:['setTimeout']});
  for (const mode of ['offline', 'timeout', 'corrupt']) {
    const f = await fixture(t);
    f.modes.download = mode;
    let stalled;
    const fetcher=f.updates.fetcher;
    f.updates.fetcher=(url,options)=>{
      const pending=fetcher(url,options);
      if (mode==='timeout' && url.startsWith('https://download.caibao.media/')) {
        stalled=options.signal;
        assert.equal(stalled.aborted,false);
        queueMicrotask(()=>t.mock.timers.tick(f.updates.idleMs));
      }
      return pending;
    };
    await download(f);
    if (mode==='timeout') assert.equal(stalled?.aborted,true);
    assert.equal(f.updates.status, 'ready',mode+' '+f.updates.error);
    assert.ok(f.calls.at(-1).endsWith('/v0.2.3/BiliLiveEditor-0.2.3-win-x64-setup.exe'));
    assert.deepEqual(await fs.readFile(await f.updates.installPath()), f.payloads.get(packageName('0.2.3', 'win32-x64')));
    assert.deepEqual(await fs.readdir(f.updates.root), [f.updates.candidate.name]);
  }
});
test('取消主渠道下载不触发备用下载；两个渠道校验都失败时不能安装', async t => {
  const f = await fixture(t); f.modes.download = 'stream'; await f.updates.check(); f.updates.download(f.updates.candidate.key);
  while (!f.updates.received) await new Promise(resolve => setTimeout(resolve, 1));
  f.updates.cancel(); await f.updates.downloadTask;
  assert.ok(!f.calls.some(url => url.startsWith('https://github.com/')));
  assert.equal(f.updates.ready, null); assert.deepEqual(await fs.readdir(f.updates.root), []);
  const g = await fixture(t); g.modes.download = 'corrupt'; g.modes.github = 'corrupt'; await download(g);
  assert.equal(g.updates.ready, null); assert.equal(g.updates.status, 'available');
  await assert.rejects(g.updates.installPath());
});
test('两个检查渠道都失败不误报最新；GitHub 限流不阻止随后恢复的主渠道', async t => {
  const f = await fixture(t); f.modes.check = 'offline'; f.modes.github = 'limited'; await f.updates.check();
  assert.equal(f.updates.status, 'error'); assert.equal(f.updates.checkedAt, 0);
  assert.ok(f.updates.retryAt > 0);
  f.modes.check = undefined; f.advance(10000); await f.updates.check();
  assert.equal(f.updates.status, 'available'); assert.equal(f.updates.error, '');
  assert.equal(f.updates.retryAt, 0);
});
test('校验绑定发布密钥、版本、架构和固定目标，拒绝恶意跳转', async t => {
  const f = await fixture(t), envelope = signed(f.manifest);
  assert.equal(validateMirrorUpdate(envelope, { version: '0.2.3' }, 'win32-x64', keys.publicKey), null);
  assert.throws(() => validateMirrorUpdate(envelope, current, 'linux-x64', keys.publicKey));
  assert.throws(() => validateMirrorUpdate({ ...envelope, data: envelope.data + '=' }, current, 'win32-x64', keys.publicKey));
  assert.throws(() => validateMirrorUpdate(envelope, current, 'win32-x64', generateKeyPairSync('ed25519').publicKey));
  for (const location of ['http://127.0.0.1/private', 'https://evil.example/file', 'https://caibao-releases-1393257344.cos.ap-singapore.myqcloud.com/another/file.exe']) {
    const calls = [];
    await assert.rejects(caibaoFetch('https://download.caibao.media/caibo-recorder/0.2.3/BiliLiveEditor-0.2.3-win-x64-setup.exe', { fetcher: async url => { calls.push(url); return new Response(null, { status: 302, headers: { location } }); } }));
    assert.equal(calls.length, 1);
  }
});
test('菜包宇宙链接在 Windows、Mac 桌面桥和浏览器中打开固定官网', async () => {
  const source = (await fs.readFile(new URL('../src/desktop.js', import.meta.url), 'utf8')).replace("import { ui } from '../shared/ui-copy.js';", '').replace(/export /g, '');
  for (const platform of ['windows', 'mac', 'browser']) {
    const messages = [], opened = [];
    const window = { addEventListener() {}, open: (...args) => opened.push(args) };
    if (platform === 'windows') window.chrome = { webview: { addEventListener() {}, postMessage: value => messages.push(value) } };
    if (platform === 'mac') window.webkit = { messageHandlers: { caibo: { postMessage: value => messages.push(value) } } };
    vm.runInNewContext(source + '\nopenStudioPage();', { ui, window, setTimeout, clearTimeout });
    if (platform === 'browser') assert.equal(opened[0][0], 'https://www.caibao.media/');
    else { assert.equal(messages[0].action, 'openExternal'); assert.equal(messages[0].url, 'https://www.caibao.media/'); assert.equal(opened.length, 0); }
  }
});

test('主源签名损坏不能触发备用源降级',async t=>{const f=await fixture(t);f.modes.check='tampered';await f.updates.check();assert.equal(f.updates.status,'error');assert.equal(f.updates.candidate,null);assert.equal(f.calls.length,1);});

test('test mirror is opt-in, uses its own download path, and still allows the matching formal release', async t => {
  const f = await fixture(t);
  let stableVersion = '0.2.3';
  const betaVersion = '0.2.4-beta.1';
  const manifestFor = version => ({
    ...f.manifest, version, platforms: Object.fromEntries(Object.entries(f.manifest.platforms)
      .map(([platform,item]) => [platform,{...item,name:packageName(version,platform)}])),
  });
  const fetcher = f.updates.fetcher;
  f.updates.fetcher = async (url, options) => {
    if (url === CAIBAO_UPDATE_URL || url === CAIBAO_BETA_UPDATE_URL) {
      f.calls.push(url);
      return Response.json(signed(manifestFor(url === CAIBAO_UPDATE_URL ? stableVersion : betaVersion)));
    }
    const base = 'https://download.caibao.media/caibo-recorder/beta/';
    if (url.startsWith(base)) {
      f.calls.push(url);
      return new Response(f.payloads.get(packageName('0.2.3','win32-x64')));
    }
    return fetcher(url,options);
  };
  await f.updates.check();
  assert.deepEqual(f.calls,[CAIBAO_UPDATE_URL]);
  const preview=await f.updates.setBetaEnabled(true);
  assert.equal(preview.candidate.version,betaVersion);
  assert.ok(f.calls.includes(CAIBAO_BETA_UPDATE_URL));
  f.updates.download(preview.candidate.key);
  await f.updates.downloadTask;
  assert.equal(f.updates.status,'ready');
  assert.equal(f.calls.at(-1),'https://download.caibao.media/caibo-recorder/beta/'+betaVersion+'/'+preview.candidate.name);
  stableVersion='0.2.4';
  f.advance(61000);
  assert.equal((await f.updates.check()).candidate.version,'0.2.4');
  assert.ok(f.calls.every(url=>!url.includes('github.com')));
});
