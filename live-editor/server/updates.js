import { checkBase, deltaName, validDelta } from './update-delta.js';
import { UPDATE_VERSION_PATTERN } from './update-helper.js';
import { recoverApplications } from './update-application-cleanup.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fingerprint } from './storage-files.js';
import { checkedDownloadFile, directoryIdentity, downloadPath, removeDownload, verifyDownload } from './update-download-cache.js';
import { readSignedManifest, UPDATE_PUBLIC_KEY } from './update-trust.js';
import { findHistoricalDownloadReceipts, readHistoricalDownloads } from './update-history.js';

export const UPDATE_REPOSITORY = 'kk12091209/Caibaoliverecorder';
const RELEASES_API = `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases`;
const RELEASE_API = RELEASES_API + '/latest';
const PRERELEASE_API = RELEASES_API + '?per_page=30';
export const CAIBAO_UPDATE_URL = 'https://caibao.media/releases/caibo-recorder-update.json';
export const CAIBAO_BETA_UPDATE_URL = 'https://caibao.media/releases/caibo-recorder-beta-update.json';
export const CAIBAO_MAC_BETA_UPDATE_URL = 'https://caibao.media/releases/caibo-recorder-mac-beta-update.json';
const DOWNLOAD_ORIGIN = 'https://download.caibao.media';
const COS_ORIGIN = 'https://caibao-releases-1393257344.cos.ap-singapore.myqcloud.com';
const DAY = 86400000, MAX_PACKAGE = 512 * 1024 * 1024;
const CHECK_CACHE_MS = 60000, FAILED_CHECK_RETRY_MS = 10000;
const RATE_LIMIT_MESSAGE = '更新服务暂时限制请求，请等待恢复后重试。';
const storageError=error=>['EACCES','EPERM','ENOSPC','EROFS','EDQUOT','EMFILE','ENFILE'].includes(error?.code);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => { throw Object.assign(new Error(message),{updateError:true}); };
export const buildIdentity = ({version,revision}) => `${version}-r${revision}`;
function releaseIdentity(value) {
  if (typeof value?.version !== 'string' || !UPDATE_VERSION_PATTERN.test(value.version) || (value.revision !== undefined && (!Number.isSafeInteger(value.revision) || value.revision < 1))) fail('更新版本信息无效。');
  const parts=value.version.split('.').map(Number);
  const legacy=!isPrerelease(value.version)&&parts[0]===0&&parts[1]===1&&parts[2]<=6;
  if(value.buildId!==undefined){
    if(isPrerelease(value.version)||!value.revision||value.revision>99999||value.buildId!==buildIdentity(value))fail('构建编号无效。');
    return value.buildId;
  }
  return legacy ? `${value.version}-r${value.revision??1}` : value.version;
}
export const isPrerelease = version => !!UPDATE_VERSION_PATTERN.exec(version)?.[2];
export function newerRelease(candidate, current) {
  releaseIdentity(candidate); releaseIdentity(current);
  const [, aBase, aBeta] = UPDATE_VERSION_PATTERN.exec(candidate.version);
  const [, bBase, bBeta] = UPDATE_VERSION_PATTERN.exec(current.version);
  const a = aBase.split('.').map(Number), b = bBase.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  if (aBeta || bBeta) return (aBeta ? Number(aBeta) : Infinity) > (bBeta ? Number(bBeta) : Infinity);
  if(candidate.buildId||current.buildId)return (candidate.revision??1)>(current.revision??1);
  // Older 0.1.6 installations can still recognize their historical updates.
  return a[0]===0&&a[1]===1&&a[2]<=6&&(candidate.revision??1)>(current.revision??1);
}
export function packageName(version, platform) {
  return platform==='win32-x64' ? `BiliLiveEditor-${version}-win-x64-setup.exe` : platform==='darwin-arm64' ? `Caibo-${version}-macos-arm64.dmg` : '';
}
function receiptName(saved,platform) {
  return saved.deltaFrom===undefined ? packageName(saved.version,platform) :
    deltaName(platform,saved.deltaFrom,saved.buildId);
}
function macOnlyPreview(manifest) {
  const platforms=manifest.platforms;
  return manifest.channel==='beta' && platforms && Object.hasOwn(platforms,'darwin-arm64') &&
    Object.keys(platforms).length===1;
}
export function publicationTag(manifest) {
  releaseIdentity(manifest);
  if(manifest.buildId){
    if(!['stable','beta'].includes(manifest.channel))fail('更新渠道信息无效。');
    return `v${manifest.version}${manifest.channel==='beta'?'-beta.'+manifest.revision:''}`;
  }
  if(manifest.channel!==undefined)fail('更新渠道信息无效。');
  return 'v'+manifest.version;
}
function releaseAsset(release, name) {
  const items=release.assets?.filter(asset=>asset.name===name);
  if(items?.length!==1)fail('发布附件尚未准备完整，请稍后检查。');
  const asset=items[0];
  const expected=`https://github.com/${UPDATE_REPOSITORY}/releases/download/${release.tag_name}/${name}`;
  if(asset.state!=='uploaded'||asset.browser_download_url!==expected||!/^sha256:[a-f0-9]{64}$/.test(asset.digest)||!Number.isSafeInteger(asset.size)||asset.size<=0)fail('发布附件校验信息无效。');
  return asset;
}
export function validateUpdate(release, manifest, current, platform, { beta = false, observeBuild, mirror = false } = {}) {
  const key=releaseIdentity(manifest), tag=publicationTag(manifest), prerelease=isPrerelease(tag.slice(1));
  if(manifest.schema!==1||release.draft||release.prerelease!==prerelease||(prerelease&&!beta)||release.tag_name!==tag)fail('更新渠道信息无效。');
  const sameBuild=!!manifest.buildId&&manifest.buildId===current.buildId;
  const newer=newerRelease(manifest,current);
  if(!newer&&!(sameBuild&&observeBuild))return null;
  if(prerelease&&macOnlyPreview(manifest)&&platform!=='darwin-arm64')return null;
  const item=manifest.platforms?.[platform],name=packageName(manifest.version,platform);
  if(!name||!item||item.name!==name||!/^[a-f0-9]{64}$/.test(item.sha256)||!Number.isSafeInteger(item.size)||item.size<=0||item.size>MAX_PACKAGE)fail('尚无适用于当前系统的更新包。');
  const asset=releaseAsset(release,name);
  if(asset.digest!==`sha256:${item.sha256}`||asset.size!==item.size)fail('安装包与更新清单不一致，请稍后检查。');
  if(!Array.isArray(manifest.notes)||manifest.notes.length>12||manifest.notes.some(note=>typeof note!=='string'||note.length>500))fail('更新说明无效。');
  const candidate={key,version:manifest.version,prerelease,revision:manifest.revision??1,notes:manifest.notes,name,size:item.size,sha256:item.sha256,url:asset.browser_download_url};
  if(manifest.buildId)Object.assign(candidate,{buildId:manifest.buildId,channel:manifest.channel});
  // A patch is optional. Its identity is bound to this exact signed full
  // package, including the revision when both releases share a version.
  if(newer&&manifest.buildId&&Array.isArray(item.deltas)&&item.deltas.length<=8){
    const deltas=item.deltas.filter(d=>validDelta(d,platform,key,item));
    if(deltas.length&&new Set(deltas.map(d=>d.from)).size===deltas.length){
      candidate.deltas=deltas.filter(d=>{
        if(mirror)return true;
        try{
          const patch=releaseAsset(release,d.name);
          return patch.digest==='sha256:'+d.sha256&&patch.size===d.size;
        }catch{return false;}
      });
    }
  }
  if(sameBuild)observeBuild?.(candidate);
  return newer?candidate:null;
}

export function validateMirrorUpdate(envelope, current, platform, publicKey = UPDATE_PUBLIC_KEY, {beta=false,macBeta=false,observeBuild} = {}) {
  const manifest = readSignedManifest(envelope, publicKey);
  if(macBeta&&(!beta||platform!=='darwin-arm64'||!macOnlyPreview(manifest)))fail('Mac 测试版清单的发布类型无效。');
  const tag=publicationTag(manifest);
  const targets=beta&&macOnlyPreview(manifest)?['darwin-arm64']:['win32-x64','darwin-arm64'];
  const assets = targets.map(id => {
    const item = manifest.platforms?.[id];
    if (!item || item.name !== packageName(manifest.version, id) || !/^[a-f0-9]{64}$/.test(item.sha256) || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > MAX_PACKAGE) fail('菜包更新文件信息无效。');
    return { ...item, state: 'uploaded', digest: `sha256:${item.sha256}`, browser_download_url: `https://github.com/${UPDATE_REPOSITORY}/releases/download/${tag}/${item.name}` };
  });
  const next = validateUpdate({ tag_name:tag, draft:false, prerelease:beta, assets },manifest,current,platform,{beta,observeBuild,mirror:true});
  return next && { ...next, url: `${DOWNLOAD_ORIGIN}/caibo-recorder${beta?'/beta':''}/${tag.slice(1)}/${next.name}`, fallbackUrl: next.url };
}

export async function caibaoFetch(url, { fetcher = fetch, signal } = {}) {
  const start = new URL(url);
  const packagePath = /^\/caibo-recorder\/\d{1,5}\.\d{1,5}\.\d{1,5}\/(?:BiliLiveEditor-[\d.]+-win-x64-setup\.exe|Caibo-[\d.]+-macos-arm64\.dmg)$/;
  const betaPath = /^\/caibo-recorder\/beta\/(\d{1,5}\.\d{1,5}\.\d{1,5})(-beta\.[1-9]\d{0,4})\/([^/]+)$/;
  const betaParts=betaPath.exec(start.pathname);
  const isBetaPackage=betaParts&&[betaParts[1],betaParts[1]+betaParts[2]].some(version=>
    ['win32-x64','darwin-arm64'].some(platform=>packageName(version,platform)===betaParts[3]));
  const isManifest = [CAIBAO_UPDATE_URL, CAIBAO_BETA_UPDATE_URL, CAIBAO_MAC_BETA_UPDATE_URL].includes(start.href);
  if (!isManifest && (start.origin !== DOWNLOAD_ORIGIN || !(packagePath.test(start.pathname) || isBetaPackage))) fail('菜包更新地址不受信任。');
  const expectedPath = start.pathname;
  for (let redirects = 0; redirects <= 3; redirects++) {
    const address = new URL(url);
    if (address.username || address.password || address.search || address.hash || (!isManifest && (![DOWNLOAD_ORIGIN, COS_ORIGIN].includes(address.origin) || address.pathname !== expectedPath))) fail('菜包更新跳转不受信任。');
    const response = await fetcher(url, { redirect: 'manual', signal, headers: { 'User-Agent': 'Caibo-Updater', Accept: 'application/octet-stream' } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location'); await response.body?.cancel();
      if (!location || isManifest) fail('菜包更新跳转无效。');
      url = new URL(location, url).href; continue;
    }
    if (!response.ok) { await response.body?.cancel(); fail('菜包更新源暂时不可用。'); }
    return response;
  }
  fail('菜包更新跳转次数过多。');
}

// Only the project's GitHub endpoint and GitHub's release CDN are contacted.
// Redirects are inspected before following them; no URL comes from the UI.
export async function githubFetch(url,{fetcher=fetch,signal,now=Date.now}={}) {
  for(let redirects=0;redirects<=5;redirects++){
    signal?.throwIfAborted();
    const address=new URL(url);
    const api=address.href===RELEASE_API||address.href===PRERELEASE_API;
    const release=address.origin==='https://github.com'&&address.pathname.startsWith(`/${UPDATE_REPOSITORY}/releases/download/`);
    const cdn=['release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(address.hostname)&&address.protocol==='https:'&&!address.port;
    if(address.username||address.password||(!api&&!release&&!cdn))fail('更新下载地址不受信任。');
    const response=await fetcher(url,{redirect:'manual',signal,headers:{'User-Agent':'Caibo-Updater','Accept':api?'application/vnd.github+json':'application/octet-stream'}});
    if([301,302,303,307,308].includes(response.status)){
      const location=response.headers.get('location');await response.body?.cancel();
      if(!location)fail('更新下载跳转无效。');url=new URL(location,url).href;continue;
    }
    if(!response.ok){
      const retry=response.headers.get('retry-after'),remaining=response.headers.get('x-ratelimit-remaining');
      let limited=response.status===429||(response.status===403&&(remaining==='0'||retry!==null));
      if(response.status===403&&!limited){
        try{const message=JSON.parse((await boundedBytes(response,16384)).toString('utf8')).message||'';limited=/\brate limit\b|abuse detection/i.test(message);}catch{}
      }else await response.body?.cancel();
      if(limited){
        const time=now(),after=retry!==null&&/^\d+$/.test(retry.trim())?time+Number(retry)*1000:Date.parse(retry??'');
        const reset=remaining==='0'?Number(response.headers.get('x-ratelimit-reset'))*1000:NaN;
        const deadlines=[after,reset].filter(value=>Number.isSafeInteger(value)&&value>time&&value<=8640000000000000);
        throw Object.assign(new Error(RATE_LIMIT_MESSAGE),{updateError:true,retryAt:deadlines.length?Math.max(...deadlines):time+60000});
      }
      fail(response.status===403?'更新服务拒绝了请求（403），请稍后重试或检查网络。':'暂时无法获取更新，请检查网络后重试。');
    }
    return response;
  }
  fail('更新下载跳转次数过多。');
}
async function boundedBytes(response,limit) {
  let length=0;const chunks=[];
  try{for await(const chunk of response.body){length+=chunk.length;if(length>limit)fail('更新信息过大，已停止读取。');chunks.push(chunk);}}
  catch(error){await response.body?.cancel().catch(()=>{});throw error;}
  return Buffer.concat(chunks);
}

export class Updates {
  constructor(store,{current,platform=`${process.platform}-${process.arch}`,fetcher=fetch,now=Date.now,activity=()=>({}),checkTimeoutMs=15000,downloadTimeoutMs=1800000,idleMs=45000,mirror=true,mirrorTimeoutMs=5000,mirrorPublicKey=UPDATE_PUBLIC_KEY,installationRoot,historicalSignatures}={}) {
    releaseIdentity(current);
    Object.assign(this,{store,current,platform,fetcher,now,activity,checkTimeoutMs,downloadTimeoutMs,idleMs,mirror,mirrorTimeoutMs,mirrorPublicKey});
    this.root=path.join(store.root,'updates');this.status='idle';this.error='';this.candidate=null;this.ready=null;this.received=0;this.closed=false;
    this.checkedAt=store.setting('update-checked-at')||0;
    this.installationRoot=installationRoot;
    this.historicalSignatures=historicalSignatures;
    this.observedHistoricalFiles=new Map();
    const retryAt=store.setting('update-retry-at');
    this.retryAt=Number.isSafeInteger(retryAt)&&retryAt>this.now()?retryAt:0;
    this.checkNotice='';this.lastCheckSucceeded=false;this.betaCheckIncomplete=false;
    if(this.retryAt){this.status='error';this.error=RATE_LIMIT_MESSAGE;}
  }
  get betaEnabled(){return this.store.setting('update-beta-enabled')===true;}
  snapshot(){
    const deferred=this.store.setting('update-deferred');
    const build=this.installedBuild();
    const current=build?{...this.current,channel:build.channel}:this.current;
    return {current,platform:this.platform,betaEnabled:this.betaEnabled,enabled:this.store.setting('update-enabled')!==false,status:this.applying?'installing':this.status,error:this.error,checkedAt:this.checkedAt,checkNotice:this.checkNotice,retryAt:this.retryAt>this.now()?this.retryAt:0,hasCache:!!this.store.setting('update-download'),candidate:this.candidate&&(({url,fallbackUrl,sha256,delta,full,...visible})=>delta?{...visible,incremental:true,fullSize:full.size}:visible)(this.candidate),received:this.received,deferred:!!(this.candidate&&deferred?.key===this.candidate.key&&deferred.until>this.now()),ignored:!!this.candidate&&this.store.setting('update-ignored-version')===this.candidate.key,autoInstall:!!this.candidate&&this.store.setting('update-auto-install')===this.candidate.key,installBlocked:(this.activity().updateBusy??this.activity().requiresExitConfirmation)?'等待当前录制、导出或素材处理完成后自动更新。':''};
  }
  installedBuild(){
    if(!this.current.buildId)return null;
    const installed=this.store.setting('update-installed-build');
    const download=this.store.setting('update-download');
    return [installed,download].find(build=>build?.buildId===this.current.buildId&&build.platform===this.platform)??null;
  }
  observeBuild(candidate,signal){
    signal.throwIfAborted();
    if(candidate.buildId!==this.current.buildId)return;
    const installed=this.installedBuild();
    if(installed&&(installed.fullSha256??installed.sha256)!==candidate.sha256)fail('同一构建编号的安装包不一致，请等待重新发布。');
    if(installed?.channel==='stable'&&candidate.channel==='beta')return;
    if(installed?.channel!==candidate.channel||this.store.setting('update-installed-build')?.buildId!==candidate.buildId)
      this.store.setting('update-installed-build',{buildId:candidate.buildId,platform:this.platform,channel:candidate.channel,sha256:candidate.sha256});
  }
  start(){if(this.started||this.closed)return;this.started=true;this.startTimer=setTimeout(()=>{this.autoCheck({startup:true});void this.cleanupRetiredDownloads();},5000);this.startTimer.unref?.();this.timer=setInterval(()=>{this.autoCheck();void this.cleanupRetiredDownloads();},3600000);this.timer.unref?.();}
  autoCheck({startup=false}={}){
    if(this.closed||!this.snapshot().enabled)return;
    // A verified stable result still counts for the UI and manual debounce.
    // Retry an unfinished beta check on the existing hourly tick, not a new timer.
    if(startup||this.betaCheckIncomplete||this.now()-this.checkedAt>=DAY)return this.check().catch(()=>{});
  }
  setEnabled(enabled){if(typeof enabled!=='boolean')fail('更新检查设置无效。');const previous=this.snapshot().enabled;this.store.setting('update-enabled',enabled);if(enabled&&!previous&&this.started)void this.autoCheck({startup:true});return this.snapshot();}
  async setBetaEnabled(enabled, coordinateChange){
    if(typeof enabled!=='boolean')fail('测试版本设置无效。');
    if(this.closed||this.changingChannel||this.applying||this.installTask||this.clearingCache)fail('更新任务正在进行，请稍后切换。');
    if(enabled===this.betaEnabled)return this.snapshot();
    if(this.downloadTask&&!this.candidate?.prerelease)fail('请等待正式版下载完成后切换。');
    this.changingChannel=true;
    try{
      const commit=()=>this.store.setting('update-beta-enabled',enabled);
      if(coordinateChange)await coordinateChange(commit);else commit();
      this.checkController?.abort();
      const autoInstall=this.store.setting('update-auto-install');
      const saved=this.store.setting('update-download');
      if(!enabled&&(isPrerelease(autoInstall)||(saved?.key===autoInstall&&saved?.channel==='beta')))this.store.setting('update-auto-install',null);
      if(!enabled&&this.candidate?.prerelease){
        this.cancel();
        this.candidate=null;
        this.ready=null;
      }
      await Promise.allSettled([this.checkTask,this.downloadTask]);
      if(!enabled&&this.ready?.prerelease)this.ready=null;
      this.status=this.ready?'ready':this.candidate?'available':'idle';
      this.error='';
      this.checkNotice='';
      this.betaCheckIncomplete=false;
      this.lastAttempt=undefined;
    }finally{this.changingChannel=false;}
    return this.check();
  }
  defer(){if(this.candidate)this.store.setting('update-deferred',{key:this.candidate.key,until:this.now()+DAY});return this.snapshot();}
  ignoreVersion(key){
    if(typeof key!=='string'||!this.candidate||key!==this.candidate.key)fail('更新信息已变化，请确认当前版本后重试。');
    this.store.setting('update-ignored-version',key);return this.snapshot();
  }
  check(){
    if(this.closed)fail('软件正在退出。');
    if(this.downloadTask||this.changingChannel||this.applying||this.installTask||this.clearingCache)return Promise.resolve(this.snapshot());
    if(this.checkTask)return this.checkTask;
    if(!this.mirror&&this.retryAt>this.now())return Promise.resolve(this.snapshot());
    const interval=this.lastCheckSucceeded?CHECK_CACHE_MS:FAILED_CHECK_RETRY_MS;
    if(this.lastAttempt!==undefined&&this.now()-this.lastAttempt<interval){
      if(!this.betaCheckIncomplete) this.checkNotice=this.lastCheckSucceeded?'刚刚已检查，显示最近的检查结果。':'上次检查未成功，请过几秒再试。';
      return Promise.resolve(this.snapshot());
    }
    this.lastAttempt=this.now();this.status='checking';this.error='';this.checkNotice='';
    this.checkController=new AbortController();
    return this.checkTask=this.checkRemote(AbortSignal.any([this.checkController.signal,AbortSignal.timeout(this.checkTimeoutMs)]))
      .catch(error=>{if(!this.closed&&!this.checkController.signal.aborted){this.lastCheckSucceeded=false;this.retryAt=error.retryAt||0;this.store.setting('update-retry-at',this.retryAt);this.error=error.updateError?error.message:'检查更新失败，请检查网络或稍后重试。';this.status=this.ready?'ready':this.candidate?'available':'error';}return this.snapshot();})
      .finally(()=>{this.checkTask=null;});
  }
  async checkRemote(signal){
    let next=await this.channelCandidate(signal,this.current), betaError;
    signal.throwIfAborted();
    if(this.betaEnabled){
      try{
        const betaSignal=AbortSignal.any([signal,AbortSignal.timeout(5000)]);
        next=await this.channelCandidate(betaSignal,next??this.current,true)||next;
      }
      catch(error){
        if(signal.aborted)throw error;
        // Keep the independently verified result of the stable check.
        betaError=error;
      }
    }
    signal.throwIfAborted();
    next=await this.transferCandidate(next);
    signal.throwIfAborted();
    this.acceptCandidate(next);
    const saved=this.store.setting('update-download');
    if(next&&saved?.key===next.key&&saved.sha256===next.sha256&&saved.name===next.name){
      try{
        const file=downloadPath(this.root,saved,next.name);
        await this.directory();
        const stat=await checkedDownloadFile(this.root,file);
        if(!signal.aborted&&stat.nlink===1n&&Number(stat.size)===next.size&&(!saved.identity||saved.identity===fingerprint(stat)))this.ready={...next,file};
      }catch{}
    }
    signal.throwIfAborted();
    this.betaCheckIncomplete=!!betaError;
    this.candidate=next;
    this.status=next?(this.ready?'ready':'available'):this.betaCheckIncomplete?'incomplete':'current';
    this.checkedAt=this.now();
    this.error='';
    if(betaError)this.checkNotice=next?'暂时无法检查测试版本，仍可更新正式版。':'已核对正式版本，暂时无法检查测试版本。';
    this.lastCheckSucceeded=true;this.retryAt=betaError?.retryAt||0;this.store.setting('update-retry-at',this.retryAt);
    this.store.setting('update-checked-at',this.checkedAt);return this.snapshot();
  }
  async channelCandidate(signal,baseline,beta=false){
    const observeBuild=candidate=>this.observeBuild(candidate,signal);
    if(this.mirror){
      let received=false;
      try{
        const timeout=beta?Math.min(2500,this.mirrorTimeoutMs):this.mirrorTimeoutMs;
        const primarySignal=AbortSignal.any([signal,AbortSignal.timeout(timeout)]);
        const macBeta=beta&&this.platform==='darwin-arm64';
        const url=macBeta?CAIBAO_MAC_BETA_UPDATE_URL:beta?CAIBAO_BETA_UPDATE_URL:CAIBAO_UPDATE_URL;
        const response=await caibaoFetch(url,{fetcher:this.fetcher,signal:primarySignal});
        received=true;
        const envelope=JSON.parse((await boundedBytes(response,131072)).toString('utf8'));
        return validateMirrorUpdate(envelope,baseline,this.platform,this.mirrorPublicKey,{beta,macBeta,observeBuild});
      }catch(error){
        if(signal.aborted||this.closed||received||error.trustFailure)throw error;
      }
    }
    return beta?this.githubBetaCandidate(signal,baseline,observeBuild):this.githubCandidate(signal,observeBuild);
  }
  async transferCandidate(next){
    if(!next?.deltas)return next;
    const {deltas,...full}=next;
    const delta=deltas.find(d=>d.from===this.current.buildId);
    if(!delta||!this.installationRoot||this.store.setting('update-delta-skip')===delta.sha256||
       this.store.setting('update-download')?.sha256===full.sha256)return full;
    try{await checkBase(this.installationRoot,this.platform,delta);}catch{return full;}
    // Never accept an arbitrary URL from the manifest or the renderer.
    const url='https://github.com/'+UPDATE_REPOSITORY+'/releases/download/'+publicationTag(full)+'/'+delta.name;
    return {...full,full,delta,url,fallbackUrl:undefined,name:delta.name,size:delta.size,sha256:delta.sha256};
  }
  useFullPackage(){
    const {full,delta}=this.candidate;
    this.store.setting('update-delta-skip',delta.sha256);
    this.received=0;
    this.ready=null;
    this.candidate=full;
    this.checkNotice='增量包不可用，已切换为完整安装包。';
    return full;
  }
  acceptCandidate(next){
    if(this.candidate?.key!==next?.key||this.candidate?.sha256!==next?.sha256)this.ready=null;
  }
  async githubCandidate(signal,observeBuild){
    if (this.retryAt > this.now()) throw Object.assign(new Error(RATE_LIMIT_MESSAGE), { updateError: true, retryAt: this.retryAt });
    const request=url=>githubFetch(url,{fetcher:this.fetcher,signal,now:this.now});
    const release=JSON.parse((await boundedBytes(await request(RELEASE_API),1024*1024)).toString('utf8'));
    if(release.draft||release.prerelease||!/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(release.tag_name))fail('更新渠道信息无效。');
    return this.githubManifestCandidate(release,request,{observeBuild});
  }
  async githubBetaCandidate(signal,baseline,observeBuild){
    if(this.retryAt>this.now())throw Object.assign(new Error(RATE_LIMIT_MESSAGE),{updateError:true,retryAt:this.retryAt});
    const request=url=>githubFetch(url,{fetcher:this.fetcher,signal,now:this.now});
    const releases=JSON.parse((await boundedBytes(await request(PRERELEASE_API),4*1024*1024)).toString('utf8'));
    if(!Array.isArray(releases)||releases.length>30)fail('测试版本列表无效。');
    let newest, candidate;
    for(const release of releases){
      const version=typeof release?.tag_name==='string'&&release.tag_name.startsWith('v')?release.tag_name.slice(1):'';
      if(release?.draft!==false||release.prerelease!==true||!isPrerelease(version))continue;
      const sameBase=baseline.buildId&&version.split('-beta.')[0]===baseline.version;
      if((!sameBase&&!newerRelease({version},baseline))||(newest&&!newerRelease({version},newest)))continue;
      candidate=release;
      newest={version};
    }
    return candidate?this.githubManifestCandidate(candidate,request,{beta:true,observeBuild},baseline):null;
  }
  async githubManifestCandidate(release,request,options,baseline=this.current){
    const asset=releaseAsset(release,'caibao-update.json');
    if(asset.size>131072)fail('更新清单过大。');
    const bytes=await boundedBytes(await request(asset.browser_download_url),131072);
    if(bytes.length!==asset.size||`sha256:${digest(bytes)}`!==asset.digest)fail('更新清单校验失败。');
    return validateUpdate(release,readSignedManifest(JSON.parse(bytes.toString('utf8')),this.mirrorPublicKey),baseline,this.platform,options);
  }
  async directory(){
    // The update cache is fixed under app data; never follow redirected folders.
    for(const directory of [this.root]){
      try{await fs.mkdir(directory,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
      const stat=await fs.lstat(directory);if(!stat.isDirectory()||stat.isSymbolicLink())fail('更新缓存目录不安全，请检查数据目录。');
    }
    return this.root;
  }
  download(key,autoInstall=false){
    if(this.closed)fail('软件正在退出。');
    if(this.checkTask||this.changingChannel||this.clearingCache||this.installTask||this.applying)fail('更新任务正在进行，请稍候。');
    if(!this.candidate||key!==this.candidate.key)fail('更新信息已变化，请重新检查。');
    if(autoInstall)this.store.setting('update-auto-install',key);
    if(this.downloadTask)return this.snapshot();
    const candidate={...this.candidate};this.status='downloading';this.error='';this.received=0;this.ready=null;
    this.downloadController=new AbortController();
    this.downloadTask=this.downloadFile(candidate,this.downloadController.signal).catch(error=>{
      if(!this.closed){this.status='available';this.error=this.downloadController.signal.aborted?'下载已取消，可重新下载。':error.message||'下载失败，请重试。';}
    }).finally(()=>{this.downloadTask=null;if(!this.closed)void this.cleanupRetiredDownloads();});
    return this.snapshot();
  }
  async downloadFile(candidate,cancelSignal){
    if(candidate.delta){
      try{
        await checkBase(this.installationRoot,this.platform,candidate.delta);
        await this.downloadAttempt(candidate,candidate.url,cancelSignal);
        return;
      }catch(error){
        if(cancelSignal.aborted||this.closed||storageError(error)||!this.candidate?.delta)throw error;
        candidate=this.useFullPackage();
      }
    }
    const urls = [...new Set([candidate.url, candidate.fallbackUrl].filter(Boolean))];
    for (let index = 0; index < urls.length; index++) {
      try { await this.downloadAttempt(candidate, urls[index], cancelSignal); return; }
      catch (error) { if (cancelSignal.aborted || this.closed || storageError(error) || index === urls.length - 1) throw error; }
    }
  }
  async downloadAttempt(candidate,url,cancelSignal){
    if(this.store.setting('update-publishing')){
      await this.recoverDownload();
      if(this.store.setting('update-publishing'))fail('上次更新暂存正在核对，请稍后重试。');
    }
    const directory=await this.directory(),temporary=path.join(directory,randomUUID()+'.part');
    const idle=new AbortController();let idleTimer;
    this.received = 0;
    const primary = new URL(url).origin === DOWNLOAD_ORIGIN;
    const pulse=()=>{clearTimeout(idleTimer);idleTimer=setTimeout(()=>idle.abort(),(primary||candidate.delta)?Math.min(this.idleMs,15000):this.idleMs);idleTimer.unref?.();};
    const signal=AbortSignal.any([cancelSignal,idle.signal,AbortSignal.timeout(this.downloadTimeoutMs)]);
    let handle,partial;
    try{
      pulse();const response=await (primary?caibaoFetch:githubFetch)(url,{fetcher:this.fetcher,signal});
      handle=await fs.open(temporary,'wx',0o600);
      partial={name:path.basename(temporary),identity:directoryIdentity(await handle.stat({bigint:true}))};
      this.store.transaction(()=>{
        const previous=this.store.setting('update-partial');
        if(previous?.identity){
          const pending=this.store.setting('update-retired-partials')??[];
          this.store.setting('update-retired-partials',[...(Array.isArray(pending)?pending:[pending]),previous]);
        }
        this.store.setting('update-partial',partial);
      });
      const hash=createHash('sha256');
      for await(const bytes of response.body){
        signal.throwIfAborted();this.received+=bytes.length;
        if(this.received>candidate.size)fail('更新包大小不符，已停止下载。');
        hash.update(bytes);await handle.writeFile(bytes);pulse();
      }
      signal.throwIfAborted();
      if(this.received!==candidate.size||hash.digest('hex')!==candidate.sha256)fail('更新包校验失败，请重新下载。');
      await handle.sync();const written=await handle.stat({bigint:true});await handle.close();handle=null;
      const existing=this.store.setting('update-download');
      if(existing?.identity&&existing.sha256===candidate.sha256&&existing.name===candidate.name&&existing.key===candidate.key){
        const file=downloadPath(directory,existing,candidate.name);
        const stat=await checkedDownloadFile(directory,file,{missing:true}).catch(()=>null);
        if(stat?.nlink===1n&&fingerprint(stat)===existing.identity){
          this.ready={...candidate,file};this.status='ready';this.error='';return;
        }
      }
      // Publish without overwriting the installed/rollback revision or any
      // unregistered file that happens to share its public package name.
      const saved={key:candidate.key,version:candidate.version,revision:candidate.revision,name:candidate.name,
        sha256:candidate.sha256,platform:this.platform};
      if(candidate.buildId)Object.assign(saved,{buildId:candidate.buildId,channel:candidate.channel});
      if(candidate.delta)Object.assign(saved,{deltaFrom:candidate.delta.from,fullSha256:candidate.full.sha256});
      const original=await checkedDownloadFile(directory,temporary),payloadIdentity=this.payloadIdentity(written);
      if(original.nlink!==1n||fingerprint(original)!==fingerprint(written))fail('更新下载临时文件已变化，已保留。');
      let file=downloadPath(directory,saved,receiptName(saved,this.platform));
      this.store.setting('update-publishing',{saved,payloadIdentity});
      let linked=false;
      try{
        await fs.link(temporary,file);linked=true;
      }catch(error){
        if(!['EEXIST','ENOSYS','ENOTSUP','EOPNOTSUPP','EPERM','EACCES','EXDEV'].includes(error.code))throw error;
        // Some portable Windows filesystems do not implement hardlinks.
        // A fresh private directory also keeps same-name revisions independent.
        saved.folder='download-'+randomUUID();
        const folder=path.join(directory,saved.folder);
        await fs.mkdir(folder,{mode:0o700});
        saved.directoryIdentity=directoryIdentity(await checkedDownloadFile(directory,folder,{directory:true}));
        this.store.setting('update-publishing',{saved,payloadIdentity});
        file=downloadPath(directory,saved,receiptName(saved,this.platform));
        await fs.rename(temporary,file);
      }
      if(linked&&!await this.releasePartial(partial))fail('更新下载临时文件已变化，已保留。');
      const published=await checkedDownloadFile(directory,file);
      if(published.nlink!==1n||this.payloadIdentity(published)!==payloadIdentity)fail('下载的更新文件已变化。');
      this.registerDownload({...saved,identity:fingerprint(published)});
      this.ready={...candidate,file};
      this.status='ready';this.error='';
    }catch(error){if(signal.aborted&&!cancelSignal.aborted)fail('下载连接中断或超时，请重试。');throw error;}
    finally{
      clearTimeout(idleTimer);await handle?.close();
      if(partial)try{
        if(await this.releasePartial(partial))this.store.setting('update-partial',null);
      }catch{ /* Keep the registered partial for recovery after a transient lock. */ }
    }
  }
  requestInstall(key=this.candidate?.key){if(this.changingChannel||!this.ready)fail('请先完成下载。');if(key!==this.candidate?.key)fail('更新信息已变化，请重新检查。');this.store.setting('update-auto-install',this.candidate.key);return this.snapshot();}
  cancel(){this.store.setting('update-auto-install',null);this.downloadController?.abort();return this.snapshot();}
  installPath(){return this.installTask??=this.verifyInstallPath().finally(()=>{this.installTask=null;});}
  async verifyInstallPath(){
    if(this.closed)fail('软件正在退出。');
    if(this.changingChannel||this.clearingCache||!this.ready||this.status!=='ready')fail('请先下载并校验更新包。');
    if(this.activity().updateBusy??this.activity().requiresExitConfirmation)fail('等待当前录制、导出或素材处理完成后自动更新。');
    await this.directory();const file=this.ready.file,stat=await checkedDownloadFile(this.root,file);
    if(stat.nlink!==1n||Number(stat.size)!==this.ready.size)fail('更新包发生变化，请重新下载。');
    const saved=this.store.setting('update-download');
    const receipt=saved?.sha256===this.ready.sha256?saved:this.ready;
    const verified=await verifyDownload(this.root,file,receipt,()=>!this.closed);
    if(!verified||verified==='missing')fail('更新包校验失败，请重新下载。');
    if(this.activity().updateBusy??this.activity().requiresExitConfirmation)fail('已有任务开始，请在任务结束后安装。');
    return file;
  }
  async recover(){
    await this.recoverApplication();
    await this.recoverDownload();
  }
  async recoverDownload(){
    const partial=this.store.setting('update-partial');
    if(partial){
      try{
        // Legacy string registrations have no file identity. Do not unlink a
        // file that another writer may since have placed at that path.
        if(typeof partial==='string'||await this.releasePartial(partial))this.store.setting('update-partial',null);
      }catch{this.error='有未完成的更新缓存，请检查缓存目录。';}
    }
    await this.cleanupRetiredPartials();
    await this.recoverPublishing();
  }
  async recoverApplication(){
    if(this.closed)return;
    if(!this.applicationRecovery)this.applicationRecovery=recoverApplications(this).then(retry=>{
      if(!retry){this.applicationPolls=0;return;}
      // Intermittent locks get a bounded retry window. The per-ticket receipt
      // remains durable after the last poll and is checked on the next launch.
      if(this.closed||this.applicationTimer||retry===true&&(this.applicationPolls??0)>=40)return;
      this.applicationPolls=(this.applicationPolls??0)+1;
      this.applicationTimer=setTimeout(()=>{
        this.applicationTimer=null;
        void this.recoverApplication().catch(()=>{});
      },retry==='deferred'?60000:retry==='active'&&this.applicationPolls>40?30000:3000);
      this.applicationTimer.unref?.();
    }).finally(()=>{this.applicationRecovery=null;});
    return this.applicationRecovery;
  }
  async releasePartial(partial){
    if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.part$/.test(partial?.name)||typeof partial.identity!=='string')return false;
    const file=path.join(this.root,partial.name),stat=await checkedDownloadFile(this.root,file,{missing:true});
    if(!stat)return true;
    if(directoryIdentity(stat)!==partial.identity)return false;
    if(stat.nlink!==1n){
      // A crash can leave both names between the non-overwriting publication
      // link and removal of the writer's name. Check the exact registered pair.
      const pending=this.store.setting('update-publishing');
      if(stat.nlink!==2n||!pending||this.payloadIdentity(stat)!==pending.payloadIdentity)return false;
      releaseIdentity(pending.saved);
      const dest=downloadPath(this.root,pending.saved,receiptName(pending.saved,this.platform));
      const published=await checkedDownloadFile(this.root,dest,{missing:true});
      if(!published||directoryIdentity(published)!==partial.identity)return false;
    }
    const current=await checkedDownloadFile(this.root,file,{missing:true});
    if(!current||fingerprint(current)!==fingerprint(stat))return false;
    await fs.unlink(file);return true;
  }
  payloadIdentity(stat){return [stat.dev,stat.ino,stat.birthtimeNs,stat.size,stat.mtimeNs].join('/');}
  registerDownload(saved){
    this.store.transaction(()=>{
      const previous=this.store.setting('update-download');
      if(previous){
        const retired=this.store.setting('update-retired-downloads')??[];
        this.store.setting('update-retired-downloads',[...(Array.isArray(retired)?retired:[retired]),previous]);
      }
      this.store.setting('update-download',saved);
      this.store.setting('update-publishing',null);
    });
  }
  async recoverPublishing(){
    const pending=this.store.setting('update-publishing');
    if(!pending)return;
    const {saved,payloadIdentity}=pending;
    let file;
    try{
      releaseIdentity(saved);
      file=downloadPath(this.root,saved,receiptName(saved,this.platform));
    }catch{
      // An invalid intent proves no ownership of a file.
      this.store.setting('update-publishing',null);return;
    }
    try{
      const stat=await checkedDownloadFile(this.root,file,{missing:true});
      if(stat?.nlink===1n&&this.payloadIdentity(stat)===payloadIdentity){
        const verified=await verifyDownload(this.root,file,saved,()=>!this.closed);
        if(verified===fingerprint(stat)){
          this.registerDownload({...saved,identity:verified});
          return;
        }
      }
      this.store.setting('update-publishing',null);
    }catch{ /* Leave unverified files and retry transient filesystem errors. */ }
  }
  downloadCleanupAllowed(){
    const activity=this.activity();
    return !this.closed&&!this.clearingCache&&!this.applying&&!this.downloadTask&&!this.installTask
      &&!this.store.setting('update-application')&&!(activity.updateBusy??activity.requiresExitConfirmation);
  }
  cleanupRetiredDownloads(){
    if(!this.cleanupTask)this.cleanupTask=this.removeRetiredDownloads().catch(()=>{}).finally(()=>{this.cleanupTask=null;});
    return this.cleanupTask;
  }
  async cleanupRetiredPartials(){
    const pending=this.store.setting('update-retired-partials');
    if(!Array.isArray(pending))return;
    for(const partial of pending){
      if(!this.downloadCleanupAllowed())return;
      try{
        if(!await this.releasePartial(partial))continue;
        const latest=this.store.setting('update-retired-partials')??[];
        this.store.setting('update-retired-partials',latest.filter(item=>item.name!==partial.name||item.identity!==partial.identity));
      }catch{ /* A Windows file lock can outlive cancellation or a second download. */ }
    }
  }
  async registerHistoricalDownloads(){
    const idle=()=>this.downloadCleanupAllowed()&&!this.changingChannel;
    if(!idle())return;
    this.historicalCandidates??=readHistoricalDownloads(
      (envelope,beta)=>validateMirrorUpdate(envelope,{version:'0.0.0'},this.platform,this.mirrorPublicKey,{beta}),
      this.historicalSignatures
    ).filter(record=>newerRelease(this.current,record));
    const protectedNames=new Set([
      packageName(this.current.version,this.platform),this.store.setting('update-download')?.name,
      this.store.setting('update-publishing')?.saved?.name,this.ready?.name,this.candidate?.name,
    ]);
    const readRetired=()=>[].concat(this.store.setting('update-retired-downloads')??[]);
    const receipts=await findHistoricalDownloadReceipts({
      root:this.root, platform:this.platform, candidates:this.historicalCandidates, existing:readRetired(),
      protectedNames, idle, observed:this.observedHistoricalFiles, checkFile:checkedDownloadFile,
    });
    if(receipts.length&&idle())this.store.setting('update-retired-downloads',[...readRetired(),...receipts]);
  }
  async removeRetiredDownloads(){
    // A failed or cancelled download can outlive a Windows file lock even
    // when the user never starts another download or restarts the app.
    const partial=this.store.setting('update-partial');
    if(partial?.identity&&this.downloadCleanupAllowed()&&!this.store.setting('update-publishing')){
      try{
        if(await this.releasePartial(partial)){
          const latest=this.store.setting('update-partial');
          if(latest?.name===partial.name&&latest.identity===partial.identity)this.store.setting('update-partial',null);
        }
      }catch{ /* Retry a still-locked partial on the next idle pass. */ }
    }
    await this.cleanupRetiredPartials();
    await this.registerHistoricalDownloads();
    const history=this.store.setting('update-retired-downloads');
    if(!Array.isArray(history)||!history.length||!this.downloadCleanupAllowed())return;
    const retired=[];
    for(const record of history){
      try{
        releaseIdentity(record);
        const file=downloadPath(this.root,record,receiptName(record,this.platform));
        if((!record.platform||record.platform===this.platform)&&(record.deltaFrom||newerRelease(this.current,record)))
          retired.push({record,file});
      }catch{ /* Retain records we cannot identify. */ }
    }
    // A missing or replaced file cannot serve as the one rollback copy.
    const stable=retired.filter(({record})=>!record.deltaFrom&&!isPrerelease(record.version)&&record.channel!=='beta')
      .sort((a,b)=>newerRelease(a.record,b.record)?-1:newerRelease(b.record,a.record)?1:0);
    let rollback=null;
    for(const item of stable){
      if(!this.downloadCleanupAllowed())return;
      try{
        const stat=await checkedDownloadFile(this.root,item.file,{missing:true});
        if(!stat||stat.nlink!==1n)continue;
        const identity=fingerprint(stat);
        if(retired.length===1||item.record.identity===identity||await verifyDownload(this.root,item.file,item.record,()=>this.downloadCleanupAllowed(),{forCleanup:true})===identity){
          rollback=item;break;
        }
      }catch{item.preserve=true;}
    }
    for(const item of retired){
      if(!this.downloadCleanupAllowed())return;
      const stillUnreferenced=()=>{
        const saved=this.store.setting('update-download');
        return this.downloadCleanupAllowed()&&(!saved||item.file!==downloadPath(this.root,saved,receiptName(saved,this.platform)));
      };
      if(item.file===rollback?.file||item.preserve)continue;
      try{
        if(!await removeDownload(this.root,item.file,item.record,stillUnreferenced))continue;
        const latest=this.store.setting('update-retired-downloads')??[];
        this.store.setting('update-retired-downloads',latest.filter(record=>JSON.stringify(record)!==JSON.stringify(item.record)));
      }catch{ /* A busy, changed or inaccessible package may be checked next time. */ }
    }
  }
  clearCache(){
    if(this.clearingCache||this.applying||this.downloadTask||this.installTask||this.checkTask||this.store.setting('update-application'))return Promise.reject(new Error('更新任务正在进行，请稍后清理。'));
    this.clearingCache=true;
    this.clearTask=this.clearRegisteredDownload().finally(()=>{this.clearingCache=false;this.clearTask=null;});
    return this.clearTask;
  }
  async clearRegisteredDownload(){
    await this.cleanupTask;
    const saved=this.store.setting('update-download');
    if(saved){
      releaseIdentity(saved);
      const file=downloadPath(this.root,saved,receiptName(saved,this.platform));
      if(!await removeDownload(this.root,file,saved,()=>!this.applying&&!this.store.setting('update-application')))
        fail('更新缓存文件已变化，已保留原文件。');
      this.store.setting('update-download',null);
    }
    this.store.setting('update-auto-install',null);
    this.ready=null;if(this.status==='ready')this.status='available';return this.snapshot();
  }
  async close(){this.closed=true;clearTimeout(this.startTimer);clearTimeout(this.applicationTimer);clearInterval(this.timer);this.checkController?.abort();this.downloadController?.abort();await Promise.allSettled([this.checkTask,this.downloadTask,this.installTask,this.cleanupTask,this.applicationRecovery,this.clearTask]);}
}
