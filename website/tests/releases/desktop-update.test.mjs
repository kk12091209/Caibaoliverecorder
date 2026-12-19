import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { compareBetaVersions, latestRecorderMacBeta, planRecorderBeta, planRelease, publishProduct, validateConfig } from '../../scripts/release-core.mjs';
import { verifyDesktopUpdate } from '../../scripts/desktop-update.mjs';
import { UPDATE_KEY_ID } from '../../scripts/update-trust.mjs';

const product = { slug: 'caibo-recorder', repository: 'owner/recorder', desktopUpdate: { fromVersion: '0.2.3' }, files: [
  { id: 'win-setup', platform: 'windows', arch: 'x64', name: 'win-{version}.exe' },
  { id: 'mac-dmg', platform: 'macos', arch: 'arm64', name: 'mac-{version}.dmg' },
] };
function release(version = '0.2.3') {
  return { tag_name: `v${version}`, draft: false, prerelease: false, published_at: '2026-10-16T00:00:00Z', target_commitish: 'a'.repeat(40), assets: [`win-${version}.exe`, `mac-${version}.dmg`, 'caibao-update.json'].map((name, index) => ({ id: index + 1, name, state: 'uploaded', size: 100 + index, digest: `sha256:${String(index).repeat(64)}` })) };
}
const plan = value => planRelease(product, value, 'https://download.caibao.media');

test('旧版保持网站镜像，新版必须同时具备签名更新附件才发布', () => {
  assert.equal(plan(release('0.2.2')).assets.length, 2);
  const next = release(); assert.equal(plan(next).assets.length, 3);
  assert.throws(() => plan({ ...next, assets: next.assets.slice(0, 2) }), /缺少/);
  assert.throws(() => validateConfig({ schemaVersion: 1, products: [{ ...product, desktopUpdate: { fromVersion: '../x' } }] }));
});
test('桌面更新签名绑定两端安装包和精确源码，不接受被改写的清单', async () => {
  const keys = generateKeyPairSync('ed25519'), p = plan(release());
  const manifest = { schema: 1, version: '0.2.3', sourceRevision: 'a'.repeat(40), notes: ['更新'], platforms: Object.fromEntries([['win32-x64', 'win-setup'], ['darwin-arm64', 'mac-dmg']].map(([platform, id]) => {
    const item = p.assets.find(asset => asset.id === id); return [platform, { name: item.name, size: item.size, sha256: item.sha256 }];
  })) };
  const envelopeFor = value => { const bytes = Buffer.from(JSON.stringify(value)); return { schema: 1, keyId: UPDATE_KEY_ID, data: bytes.toString('base64'), signature: sign(null, bytes, keys.privateKey).toString('base64') }; };
  const envelope = envelopeFor(manifest);
  assert.equal(verifyDesktopUpdate(envelope, p, keys.publicKey).version, '0.2.3');
  for (const mutate of [m => m.version = '0.2.4', m => m.sourceRevision = 'b'.repeat(40), m => m.platforms['win32-x64'].size++, m => delete m.platforms['darwin-arm64']]) {
    const changed = structuredClone(manifest); mutate(changed); assert.throws(() => verifyDesktopUpdate(envelopeFor(changed), p, keys.publicKey));
  }
  assert.throws(() => verifyDesktopUpdate({ ...envelope, signature: Buffer.alloc(64).toString('base64') }, p, keys.publicKey));
  let visible = false;
  await assert.rejects(publishProduct(p, async asset => { if (asset.id === 'mac-dmg') throw new Error('not uploaded'); }).then(() => { visible = true; }));
  assert.equal(visible, false);
});

test('explicit beta mirror verifies both installers and is excluded from the formal catalog', () => {
  const version = '0.4.3-beta.1', tag = 'v'+version;
  const prerelease = { ...release(version), prerelease:true };
  const beta = planRecorderBeta(product, prerelease, 'https://download.caibao.media', tag);
  assert.throws(() => plan(prerelease), /预发布/);
  assert.throws(() => planRecorderBeta(product, {...prerelease,draft:true}, 'https://download.caibao.media', tag), /预发布/);
  assert.ok(beta.assets.every(asset=>asset.key.startsWith('caibo-recorder/beta/'+version+'/')));
  assert.equal(beta.assets.length,3);
  assert.equal(compareBetaVersions('v0.4.3-beta.10','v0.4.3-beta.2'),1);
  const keys=generateKeyPairSync('ed25519');
  const data=Buffer.from(JSON.stringify({schema:1,version,sourceRevision:prerelease.target_commitish,notes:[],
    platforms:Object.fromEntries([['win32-x64','win-setup'],['darwin-arm64','mac-dmg']].map(([id,kind])=>{
      const {name,size,sha256}=beta.assets.find(a=>a.id===kind);
      return [id,{name,size,sha256}];
    })),
  }));
  const envelope={schema:1,keyId:UPDATE_KEY_ID,data:data.toString('base64'),signature:sign(null,data,keys.privateKey).toString('base64')};
  assert.equal(verifyDesktopUpdate(envelope,beta,keys.publicKey).version,version);
  assert.throws(()=>verifyDesktopUpdate(envelope,plan(release()),keys.publicKey),/版本/);
});

test('Mac Beta sync selects the latest complete public Mac-only release and verifies its signed installer', () => {
  const configured = { ...product, files: product.files.map(file =>
    file.id === 'win-setup' ? { ...file, name: 'win-{version}-win-x64-setup.exe' } : file) };
  const preview = (base, revision) => {
    const value = release(base);
    return {...value, tag_name:`v${base}-beta.${revision}`, prerelease:true, assets:value.assets.slice(1)};
  };
  const older = preview('0.4.13', 2), current = preview('0.4.13', 4);
  const newerDraft = {...preview('0.4.14', 1), draft:true};
  const unsigned = {...preview('0.4.13', 6), assets:current.assets.slice(0,1)};
  const windows = {...preview('0.4.13', 7), assets:[...current.assets,{name:'win-0.4.13-win-x64-setup.exe',state:'uploaded'}]};
  const chosen = latestRecorderMacBeta([newerDraft, older, unsigned, windows, current], configured);
  assert.equal(chosen, current);
  const mac = planRecorderBeta(configured, chosen, 'https://download.caibao.media', chosen.tag_name, { macOnly:true });
  assert.deepEqual(mac.assets.map(asset=>asset.id), ['mac-dmg','desktop-update']);
  assert.ok(mac.assets.every(asset=>asset.key.startsWith('caibo-recorder/beta/0.4.13-beta.4/')));
  const {name,size,sha256} = mac.assets[0];
  const manifest = {schema:1,version:'0.4.13',revision:4,buildId:'0.4.13-r4',channel:'beta',
    sourceRevision:current.target_commitish, notes:[], platforms:{'darwin-arm64':{name,size,sha256}}};
  const keys=generateKeyPairSync('ed25519');
  const envelopeFor=value=>{
    const bytes=Buffer.from(JSON.stringify(value));
    return {schema:1,keyId:UPDATE_KEY_ID,data:bytes.toString('base64'),signature:sign(null,bytes,keys.privateKey).toString('base64')};
  };
  assert.deepEqual(verifyDesktopUpdate(envelopeFor(manifest),mac,keys.publicKey),manifest);
  assert.throws(()=>verifyDesktopUpdate(envelopeFor({...manifest,platforms:{...manifest.platforms,'win32-x64':{}}}),mac,keys.publicKey),/只允许/);
  assert.throws(()=>latestRecorderMacBeta([newerDraft,unsigned,windows],configured),/尚未找到/);
});

test('官网双端测试版使用同一个标签，Mac 镜像选择旧客户端兼容的签名附件', () => {
  const configured={...product,files:product.files.map(file=>
    file.id==='win-setup'?{...file,name:'win-{version}-win-x64-setup.exe'}:file)};
  const value=release('0.4.13'), tag='v0.4.13-beta.5';
  const joint={...value,tag_name:tag,prerelease:true,assets:[
    {...value.assets[0],name:'win-0.4.13-win-x64-setup.exe'},...value.assets.slice(1),
    {id:4,name:'caibao-mac-beta-update.json',state:'uploaded',size:103,digest:'sha256:'+'3'.repeat(64)},
  ]};
  const incomplete={...joint,tag_name:'v0.4.13-beta.6',assets:joint.assets.slice(0,3)};
  assert.equal(latestRecorderMacBeta([incomplete,joint],configured),joint);
  const shared=planRecorderBeta(configured,joint,'https://download.caibao.media',tag);
  const mac=planRecorderBeta(configured,joint,'https://download.caibao.media',tag,{macOnly:true});
  assert.equal(shared.assets.find(asset=>asset.id==='desktop-update').name,'caibao-update.json');
  assert.equal(mac.assets.find(asset=>asset.id==='desktop-update').name,'caibao-mac-beta-update.json');
  assert.deepEqual(mac.assets.find(asset=>asset.id==='mac-dmg'),shared.assets.find(asset=>asset.id==='mac-dmg'));
});
