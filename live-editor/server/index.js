import { closeAppWith, recoverAppTasks } from './app-lifecycle.js';
import { appActivity, hasRecording, hasIndexing } from './app-activity.js';
import { workbenchSettings, workbenchSnapshot, workbenchLibrary } from './workbench-snapshot.js';
import { WorkbenchEvents } from './workbench-events.js';
import { json, body, sendFile } from './http-response.js';
import { handleSystemRoutes } from './system-routes.js';
import { handleSettingsRoutes } from './settings-routes.js';
import { handleMaterialRoutes } from './material-routes.js';
import { LotteryRecorder } from './lottery-records.js';
import fs from 'node:fs/promises';
import {requireLocalAccess} from './local-access.js';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRecoveredStore } from './data-recovery.js';
import { Ingestor } from './ingest.js';
import {GiftIcons} from './gift-icons.js';
import { CompactStorage } from './compact-storage.js';
import { Media } from './media.js';
import { MAX_FONT_BYTES } from './danmaku-font.js';
import { BackgroundPreparation } from './background-preparation.js';
import {validCacheWarningGiB,validCacheWarningThreshold,acknowledgeCacheWarning} from './preparation-cache-warning.js';
import {validCacheWarningGB,cacheWarningInGiB} from '../shared/cache-warning-units.js';
import {ui} from '../shared/ui-copy.js';
import { LiveRecordingHealth } from './live-recording-health.js';
import { LivePreparationPolicy } from './live-preparation-policy.js';
import { liveSystemResources } from './live-system-resources.js';
import { JobDeletion } from './job-deletion.js';
import { DeletionMaintenance } from './deletion-maintenance.js';
import { SessionDeletion } from './session-deletion.js';
import { WaveformService } from './waveform.js';
import { DensityService } from './density.js';
import { MultiPlatformRecorder } from './multi-platform-recorder.js';
import { RecordingPolicy } from './recording-policy.js';
import { serveBilibiliHls } from './bilibili-hls-bridge.js';
import { resolveRuntimeTool, resolveProjectRoot } from './runtime-paths.js';
import { ServiceRuntime } from './service-runtime.js';
import { DesktopExit } from './desktop-exit.js';
import { Updates, buildIdentity } from './updates.js';
import { AutoUpdate } from './auto-update.js';
import { DailyDiagnostics } from './diagnostics.js';
import { listenLocal } from './local-endpoint.js';
import { DanmakuStylePreview } from './danmaku-style-preview.js';
import { LinkmicIndex } from './linkmic.js';
import {AutoPost} from './auto-post.js';
import {BilibiliPublisher} from './bilibili-publisher.js';
import {QuickPublish} from './quick-publish.js';
import {PlatformCredentials,COOKIE_PLATFORMS} from './platform-credentials.js';
import {PlatformCookieValidation} from './platform-cookie-validation.js';

const appRoot=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export async function createApp(options={}) {
  const root=path.resolve(options.data??process.env.EDITOR_DATA??path.join(appRoot,'data'));
  options.onStartup?.('检查数据目录与已有后台');
  const runtime=await ServiceRuntime.acquire(root,appRoot,{managed:options.desktopManaged??process.env.EDITOR_DESKTOP_MANAGED==='1',...options.runtimeOptions});
  runtime.onStartup=options.onStartup;
  try{
    const packageInfo=JSON.parse(await fs.readFile(path.join(appRoot,'package.json'),'utf8'));
    runtime.diagnostics=await DailyDiagnostics.open(root,{version:packageInfo.version,
      buildId:buildIdentity({version:packageInfo.version,revision:packageInfo.buildRevision??1}),...options.diagnosticOptions});
    runtime.diagnostics.protectSecret(runtime.token);
    if(runtime.leaseRecovered)runtime.diagnostics.record('数据恢复','异常后台锁已隔离并重新建立；原素材保留',{level:'警告',important:true});
    await runtime.startup('初始化运行日志');
    return await createManagedApp(options,runtime);
  }catch(error){runtime.diagnostics?.record('启动',error,{level:'错误'});await runtime.diagnostics?.close('启动失败，后台退出');await runtime.release();throw error;}
}
async function createManagedApp(options,runtime) {
  let port=Number(options.port??process.env.EDITOR_PORT??0);
  const root=runtime.root,diagnostics=runtime.diagnostics;
  const projectRoot=resolveProjectRoot(appRoot,options.projectRoot??process.env.EDITOR_PROJECT_ROOT);
  const ffmpeg=resolveRuntimeTool(projectRoot,'ffmpeg',{override:options.ffmpeg});
  const ffprobe=resolveRuntimeTool(projectRoot,'ffprobe',{override:options.ffprobe});
  const executable=options.noRecorder?'':resolveRuntimeTool(projectRoot,'recorder',{override:options.recorder,required:false});
  await runtime.startup('打开素材数据库');
  const store=await openRecoveredStore(root,diagnostics);
  if(options.readCleanupVolume)store.readCleanupVolume=options.readCleanupVolume;
  const credentials=await new PlatformCredentials(root,{diagnostics,...options.credentialOptions,store}).initialize();
  const publisher=new BilibiliPublisher(store,credentials,options.publisherOptions);
  await publisher.initialize();
  if(options.defaultExportRoot||process.env.EDITOR_EXPORT_ROOT)store.defaultExportRoot=path.resolve(options.defaultExportRoot||process.env.EDITOR_EXPORT_ROOT);
  store.projectRoot=path.resolve(options.projectRoot??(options.data?path.dirname(root):projectRoot));
  const ingestor=new Ingestor(store),media=new Media(store,{ffmpeg,ffprobe}),storage=new CompactStorage(store),jobDeletion=new JobDeletion(store,media);
  store.giftIcons=new GiftIcons(store,{ffmpeg});
  setImmediate(()=>store.giftIcons.archive.backfill());
  const waveform=new WaveformService(store,media),density=new DensityService(store),stylePreview=new DanmakuStylePreview(media);
  store.density=density;
  const policy=!options.noRecorder||options.recordingPolicyOptions ? new RecordingPolicy(store,{
    channel:()=>store.setting('update-beta-enabled')===true?'beta':'stable', ...options.recordingPolicyOptions,
  }) : undefined;
  if(policy)await policy.restore();
  const recorder=new MultiPlatformRecorder(store,{credentials,executable,ffmpeg,port:Number(options.recorderPort??process.env.RECORDER_PORT??0),editorPort:port,douyin:options.douyin,xiaohongshu:options.xiaohongshu,douyinFollow:options.douyinFollow,bilibiliResolver:options.bilibiliResolver,policy});
  const lotteries=new LotteryRecorder(store,options.lotteryOptions);
  const cookieValidation=new PlatformCookieValidation(credentials,recorder.platforms,{diagnostics});
  const credentialSnapshot=()=>({...credentials.snapshot(),checks:Object.fromEntries(COOKIE_PLATFORMS.map(platform=>[platform,cookieValidation.status(platform)])),bilibiliCore:{...recorder.bilibili.credentialStatus}});
  media.isRecording=()=>hasRecording(store,recorder);
  const linkmic=new LinkmicIndex(store,{resolver:recorder.douyin.resolver,ffmpeg});store.linkmic=linkmic;
  let closing=false,app,startupRecovery;
  store.recovery.recovering=true;
  const deletingSessions=new SessionDeletion({store,storage,waveform,media,density,idleMs:options.deletionIdleMs??30000,retryMs:options.deletionRetryMs??1000});
  let autoUpdate,autoPost;
  const liveOptions=options.preparationOptions?.liveOptions||{},liveResources=liveOptions.resources||liveSystemResources();
  media.livePreparationResources=liveResources;
  const liveHealth=new LiveRecordingHealth({store,recorder,ingestor,media,resources:liveResources,
    blocked:()=>closing||store.recovery.recovering||autoUpdate?.applying||storage.busy||
      (!options.noRecorder&&recorder.connectionPending)||media.hasForegroundWork?.()||
      hasIndexing(store)});
  const preparation=new BackgroundPreparation(store,media,{
    ...options.preparationOptions,
    liveOptions:{...liveOptions,context:liveOptions.context||(()=>liveHealth.context()),policy:liveOptions.policy||new LivePreparationPolicy({resources:liveResources})},
    busyReason:()=>{
      if(closing||store.recovery.recovering||autoUpdate?.applying)return 'foreground';
      if(!options.noRecorder&&recorder.connectionPending)return 'connection';
      if(media.hasForegroundWork?.({includeInteractive:false}))return 'export';
      if(storage.busy)return 'compaction';
      if(hasIndexing(store))return 'indexing';
      if(hasRecording(store,recorder))return 'recording';
      return '';
    }
  });
  void media.renderCache.loadAll().catch(error=>diagnostics.record('缓存目录检查',error,{level:'警告'}));
  media.preparation=preparation;store.preparation=preparation;store.renderCache=media.renderCache;
  store.temporaryWorkspaces=media.temporaryWorkspaces;
  const closeAction=()=>{const saved=store.setting('window-close-action');return ['exit','background'].includes(saved)?saved:'ask';};
  const previewTimestamp=()=>store.setting('preview-timestamp')===true;
  const settingsSnapshot=()=>workbenchSettings(store,media,closeAction,previewTimestamp);
  function validateCloseAction(value){if(!['ask','exit','background'].includes(value))throw new Error('请选择有效的关闭窗口方式。');}
  const packageInfo=JSON.parse(await fs.readFile(path.join(appRoot,'package.json'),'utf8'));
  const current={version:packageInfo.version,revision:packageInfo.buildRevision??1};
  if(packageInfo.releaseChannel==='beta')current.channel='beta';
  if(packageInfo.buildRevision!==undefined&&!current.version.includes('-beta.'))current.buildId=buildIdentity(current);
  const installationRoot=runtime.managed?(process.platform==='darwin'?path.resolve(appRoot,'../../..'):projectRoot):undefined;
  const updates=new Updates(store,{current,activity,installationRoot,...options.updateOptions});
  // Until the normal close handler takes ownership, unwind partial startup
  // in dependency order. A cleanup failure must not hide the original error.
  async function failStartup(error,listener) {
    closing=true;
    for (const release of [
      ()=>cookieValidation.close(),()=>liveHealth.close(),()=>updates.close(),
      ()=>publisher.close(),()=>media.close(),()=>recorder.close(),()=>media.waitForSaves(),
      ()=>listener?.listening && new Promise(resolve=>listener.close(resolve)),
      ()=>credentials.close(),()=>store.close()
    ]) {
      try {await release();}
      catch (failure) {diagnostics.record('启动清理',failure,{level:'警告'});}
    }
    throw error;
  }
  try {
    await runtime.startup('检查上次更新状态');
    await updates.recover();
  } catch(error) {return failStartup(error);}
  const desktopExit=new DesktopExit({runtime,activity,recorder,media,preparation,close:()=>app.close()});
  const deleteMaterial=(id,options)=>deletingSessions.delete(id,options);
  function cleanupBusyReason(){
    if(closing || store.recovery.recovering || autoUpdate?.applying)return '等待后台就绪';
    if(recorder.rooms.some(room=>room.recording))return '正在录制，空闲后补清';
    if(deletingSessions.size)return '正在清理素材';
    if(media.previews.size)return '正在预览，结束后补清';
    if(media.hasForegroundWork())return '正在处理媒体任务，空闲后补清';
    if(ingestor.busy || storage.busy || waveform.active || preparation.active ||
        store.get("SELECT id FROM sessions WHERE deleted_at='' AND status<>'finished' LIMIT 1"))return '等待素材录制或整理结束';
    return '';
  }
  const deletionMaintenance=new DeletionMaintenance(store,{remove:deleteMaterial,busy:()=>!!cleanupBusyReason()});
  autoUpdate=new AutoUpdate({updates,runtime,appRoot,projectRoot,activity,quit:()=>desktopExit.request(false)});
  const publicationUnavailable=()=>closing||store.recovery.recovering||autoUpdate.applying||
    (!options.noRecorder&&recorder.connectionPending);
  let writerHealth;
  const recordingWriterState=()=>{
    if(!media.isRecording()) {writerHealth=null;return {state:'idle'};}
    const now=performance.now();
    if(!writerHealth||now-writerHealth.at>=500)writerHealth={at:now,health:liveHealth.writerState()};
    return writerHealth.health;
  };
  // The same all-room writer evidence protects uploads and cache audits.
  media.cacheWriterHealth=recordingWriterState;
  const publicationRecordingState=()=>liveHealth.publicationState(recordingWriterState());
  const automaticRecordingSafe=()=>{
    const evidence=publicationRecordingState();
    return evidence.state==='idle'||liveHealth.automaticWorkHealthy(evidence);
  };
  const refreshUploadBudget=()=>{
    if(publisher.hasWork())publisher.updateRecording(publicationRecordingState());
  };
  media.automaticMediaAllowed=()=>!publicationUnavailable()&&!storage.busy&&automaticRecordingSafe();
  autoPost=new AutoPost(store,credentials,media,recorder,publicationUnavailable,publisher);
  media.automaticLiveTargets=()=>autoPost.liveTargets();
  function activity(){
    return appActivity({store,media,recorder,preparation,storage,ingestor,deletingSessions,
      publishing:publisher.hasWork(),pendingPublication:autoPost?.hasPendingExport()});
  }
  const quickPublish=new QuickPublish(store,publisher);
  jobDeletion.isPublishing=id=>autoPost.isUploadingExport(id)||quickPublish.isBusy(id);
  recorder.observeRecordings((session,key)=>autoPost.capture(session,key),(previous,key)=>autoPost.moveAnchor(previous,key));
  const library=workbenchLibrary(store,recorder);
  const snapshot=(summary=false)=>({
    ...workbenchSnapshot({store,recorder,media,diagnostics,updates,preparation,deletingSessions,root,
      settingsSnapshot,credentialWarnings:credentials.warnings(),library,summary,cleanupBusyReason}),
    autoPost:autoPost.snapshot(),
    bilibiliPublisher:publisher.snapshot(),
    quickPublish:quickPublish.snapshot(),
  });
  const workbenchEvents=new WorkbenchEvents(snapshot,{immutableSessions:true});
  const server=http.createServer(async(req,res)=>{
    try {
      let match;
      const host=req.headers.host||'';
      if(!new Set([`127.0.0.1:${port}`,`localhost:${port}`]).has(host)){json(res,{error:'无效的本机访问地址。'},403);return;}
      const url=new URL(req.url,`http://${host}`),p=url.pathname;
      const request={req,res,url,p};
      // Record only the operation name, never query strings or request bodies.
      if (req.method === 'POST' && p.startsWith('/api/')) res.once('finish', () => {
        const [, , group, target, action] = p.split('/');
        const materialAction = ['anchors','rooms','sessions','jobs','auto-post'].includes(group);
        const identifier = materialAction && /^[-\w:%]{1,128}$/.test(target || '') ? target.replace(/%3A/gi, ':') : '';
        const operation = /^[-\w]{1,40}$/.test(action || '') ? action : '';
        diagnostics.record('操作结果', `${group} / ${operation}；HTTP ${res.statusCode}${identifier ? '；对象 '+identifier : ''}`,
          {level:res.statusCode>=400?'警告':'信息',important:materialAction});
      });
      if(req.headers.origin && req.headers.origin!==`http://${host}`){json(res,{error:'不允许跨站请求。'},403);return;}
      if(p==='/internal/recorder-hls'){
        return await serveBilibiliHls(req,res,{
          token:recorder.bilibili.webhookSecret, ffmpeg, diagnostics,
          // An authenticated core can still go live during Mac update
          // verification. DesktopExit performs the final busy check.
          stopping:closing||runtime.stopping||(autoUpdate.applying&&process.platform!=='darwin'),
          shutdownSignal:recorder.bilibili.shutdown.signal,
        });
      }
      if(p!=='/internal/desktop'&&p!=='/internal/recorder-event'&&!requireLocalAccess(req,res,runtime))return;
      if(p==='/internal/desktop'){
        if(!runtime.authorized(req))return json(res,{error:'无效的桌面连接。'},403);
        const mac=process.platform==='darwin'&&runtime.managed;
        const bilibili=recorder.bilibili;
        const closedLid=()=>bilibili.standby.snapshot(bilibili.rooms,bilibili.online&&!bilibili.quitting&&!closing&&!runtime.stopping);
        if(req.method==='POST'){
          const input=await body(req);
          if(input.action==='cancelUpdate'){await autoUpdate.cancel();return json(res,runtime.status(activity()));}
          else if(input.action==='applyUpdate')return json(res,{...runtime.status(activity()),...await autoUpdate.apply(input)});
          else if(input.action==='prepareUpdate'){const updatePath=await updates.installPath();return json(res,{...runtime.status(activity()),updatePath});}
          else if(input.action==='heartbeat'){
            runtime.heartbeat(input.client,input.pid);
            diagnostics.desktop(input.client,input.pid,input.clientKind??'desktop');
            if(mac) {
              if(typeof input.closedLidWatching==='boolean') {
                const room=typeof input.closedLidRoom==='string'&&/^[1-9][0-9]{0,9}$/.test(input.closedLidRoom)?input.closedLidRoom:'';
                bilibili.standby.heartbeat(input.closedLidWatching&&!runtime.stopping&&!closing,input.bilibiliRescan,room);
              }
              return json(res,{...runtime.status(activity()),closeAction:closeAction(),closedLid:closedLid()});
            }
          }
          else if(input.action==='closedLidPreflight'&&mac&&!autoUpdate.applying){
            const status=closedLid();
            const space=status.eligible>0&&await bilibili.lifecycle.hasRecordingSpace(bilibili.directory);
            return json(res,{...runtime.status(activity()),closedLid:{...status,space}});
          }
          else if(input.action==='diagnostic'){if(typeof input.message!=='string'||input.message.length>3000)throw new Error('运行记录无效。');diagnostics.record('桌面',input.message,{level:input.warning===true?'警告':'信息'});}
          else if(input.action==='detach'){runtime.clients.delete(input.client);diagnostics.record('桌面','关闭桌面连接',{important:true});}
          else if(input.action==='setCloseAction'){validateCloseAction(input.closeAction);store.setting('window-close-action',input.closeAction);}
          else if(input.action==='quit'){diagnostics.record('用户操作',`请求退出；已确认停止任务：${input.confirmed===true?'是':'否'}`,{important:true});const decision=await desktopExit.request(input.confirmed??false);return json(res,{...runtime.status(activity()),...decision,closeAction:closeAction()});}
          else if(['exit','restart'].includes(input.action))runtime.request(input.action);
          else throw new Error('无效的桌面操作。');
        }else if(req.method!=='GET')return json(res,{error:'请求方式无效。'},405);
        return json(res,{...runtime.status(activity()),closeAction:closeAction()});
      }
      if(store.recovery.recovering&&req.method==='POST'&&p.startsWith('/api/')&&!['/api/folders/open'].includes(p))return json(res,{error:'正在恢复上次任务，请稍候；原始素材已保留。'},503);
      if((runtime.stopping||autoUpdate.applying)&&req.method==='POST'&&p!=='/internal/recorder-event')return json(res,{error:'后台正在安全切换，请稍后再试。'},503);
      if(await handleSystemRoutes(request,{updates,credentials,recorder,cookieValidation,credentialSnapshot}))return;
      if((match=/^\/api\/danmaku-font\/([a-f0-9]{64})$/.exec(p))&&req.method==='GET')return await sendFile(req,res,await media.fonts.file({id:match[1]}));
      if((p==='/api/danmaku-font'||p==='/api/danmaku-font/draft')&&req.method==='POST'){
        const draft=p.endsWith('/draft');let imported;
        if(media.fonts.changing)throw new Error('正在保存字体，请稍后重试。');
        media.fonts.changing=true;
        try{
          if(req.headers['content-type']==='application/octet-stream'){
            const chunks=[];let length=0;for await(const chunk of req){length+=chunk.length;if(length>MAX_FONT_BYTES)throw new Error('字体超过 32 MB。');chunks.push(chunk);}imported=await media.fonts.import(Buffer.concat(chunks),{select:!draft});
          }else{if(draft)throw new Error('草稿字体请上传字体文件。');const input=await body(req);if(input.reset!==true)throw new Error('字体设置无效。');media.fonts.reset();}
          if(!draft)await preparation.invalidateTargets();
          return json(res,{font:draft?imported:media.fonts.snapshot()});
        }finally{media.fonts.changing=false;}
      }
      if(p==='/api/state'&&req.method==='GET')return json(res,snapshot(url.searchParams.get('view')==='summary'));
      if(p==='/api/events'&&req.method==='GET')return workbenchEvents.subscribe(res,url.searchParams.get('view')==='summary',url.searchParams.get('sessions')==='rows');
      const followHistory=p.match(/^\/api\/follow-users\/(\d{1,20})\/history$/);
      if(followHistory&&req.method==='GET') {
        const uid=followHistory[1];
        if(!recorder.douyin.following.targets.has(uid))return json(res,{error:'跟随用户不存在。'},404);
        return json(res,{history:recorder.douyin.following.histories([uid]).get(uid)||[]});
      }
      if(p==='/internal/recorder-event'&&req.method==='POST'){
        if(url.searchParams.get('token')!==recorder.bilibili.webhookSecret)return json(res,{error:'无效事件来源。'},403);
        await recorder.bilibili.event(await body(req));return json(res,{ok:true});
      }
      if(p==='/api/follow-users'&&req.method==='POST')return json(res,await recorder.douyin.following.add((await body(req)).url));
      if(p==='/api/anchors'&&req.method==='POST')return json(res,await recorder.addAnchor(await body(req)));
      if(p==='/api/bilibili-publication-categories'&&req.method==='GET'){
        return json(res,{categories:await publisher.categories()});
      }
      const quickJob=/^\/api\/jobs\/([a-z0-9-]{1,64})\/quick-publish$/i.exec(p);
      if(quickJob) {
        if(req.method==='GET')return json(res,await quickPublish.details(quickJob[1]));
        if(req.method==='POST')return json(res,await quickPublish.submit(quickJob[1],await body(req,16384)),202);
      }
      const autoPostAnchor=/^\/api\/anchors\/([a-z-]+)(?::|%3a)([a-z0-9]{1,24})\/auto-post$/i.exec(p);
      const autoPostRetry=/^\/api\/auto-post\/([a-z0-9-]{1,64})\/retry$/i.exec(p);
      if(autoPostRetry&&req.method==='POST')return json(res,autoPost.retry(autoPostRetry[1]));
      if(autoPostAnchor&&['GET','POST'].includes(req.method)) {
        const input=req.method==='POST'?await body(req,16384):undefined;
        return json(res,await autoPost.settings(`${autoPostAnchor[1]}:${autoPostAnchor[2]}`,input));
      }
      const anchorAction=p.match(/^\/api\/anchors\/([a-z-]+:\d{1,20}|xiaohongshu-user:[a-f0-9]{24})\/(start|stop|remove)$/);
      if(anchorAction&&req.method==='POST'&&recorder.platformForAnchor(anchorAction[1])) {
        await recorder.anchorAction(anchorAction[1],anchorAction[2],await body(req));
        if(anchorAction[2]==='remove')autoPost.remove(anchorAction[1]);
        return json(res,{anchors:recorder.anchors});
      }
      const followAction=p.match(/^\/api\/follow-users\/(\d{1,20})\/(enable|remove)$/);
      if(followAction&&req.method==='POST'){const input=await body(req);if(followAction[2]==='enable')await recorder.douyin.following.enable(followAction[1],input.enabled);else await recorder.douyin.following.remove(followAction[1],input.confirmed);return json(res,{following:recorder.douyin.followingSnapshot});}
      if(p==='/api/rooms'&&req.method==='POST'){
        const input=await body(req),result=await recorder.addRoom(input);diagnostics.record('用户操作',`添加监控；平台 ${result?.platform||'bilibili'}；房间 ${result?.roomId||result?.webRid||'见房间状态'}；自动录制=${input.autoRecord!==false}`);return json(res,result);
      }

      if(p==='/api/preparation/settings'&&req.method==='POST'){
        const input=await body(req);
        if(!input||Array.isArray(input)||typeof input!=='object'||!Object.keys(input).length||Object.keys(input).some(key=>!['enabled','liveEnabled','liveFullWhenEmpty','cacheWarningGiB','cacheWarningGB','cacheWarningEnabled'].includes(key)))throw new Error('预处理设置无效。');
        if('enabled' in input&&typeof input.enabled!=='boolean')throw new Error('请选择是否开启录制完成后的自动预处理。');
        if('liveEnabled' in input&&typeof input.liveEnabled!=='boolean')throw new Error('请选择是否开启录制时的自动提前处理。');
        if('liveFullWhenEmpty' in input&&typeof input.liveFullWhenEmpty!=='boolean')throw new Error('请选择未选片段时是否提前处理整场。');
        if('cacheWarningGiB' in input&&(!validCacheWarningGiB(input.cacheWarningGiB)||'cacheWarningGB' in input))throw new Error(ui.cacheWarning.阈值无效);
        if('cacheWarningGB' in input&&!validCacheWarningGB(input.cacheWarningGB))throw new Error(ui.cacheWarning.阈值无效);
        if('cacheWarningEnabled' in input&&typeof input.cacheWarningEnabled!=='boolean')throw new Error(ui.cacheWarning.开关无效);
        if('cacheWarningGiB' in input)store.setting('preparationCacheWarningGiB',input.cacheWarningGiB);
        if('cacheWarningGB' in input)store.setting('preparationCacheWarningGiB',cacheWarningInGiB(input.cacheWarningGB));
        if('cacheWarningEnabled' in input)store.setting('preparationCacheWarningEnabled',input.cacheWarningEnabled);
        if('enabled' in input)await preparation.setEnabled(input.enabled);
        if('liveEnabled' in input)await preparation.setLiveEnabled(input.liveEnabled);
        if('liveFullWhenEmpty' in input)await preparation.setLiveFullWhenEmpty(input.liveFullWhenEmpty);
        return json(res,preparation.snapshot());
      }
      if(p==='/api/preparation/cache/acknowledge'&&req.method==='POST'){
        const input=await body(req);
        if(!input||!Number.isSafeInteger(input.cycle)||input.cycle<1||!validCacheWarningThreshold(input.thresholdGiB))throw new Error(ui.cacheWarning.确认无效);
        await media.renderCache.loadAll();
        acknowledgeCacheWarning(store,media.renderCache.snapshot(),input);
        return json(res,preparation.snapshot());
      }
      if(p==='/api/preparation/cache/clear'&&req.method==='POST'){
        // An interrupted first block may never have reached the disk inventory.
        const sessions=new Set();
        if(preparation.active)sessions.add(preparation.active.id);
        const cache=media.renderCache;
        for(const entry of cache.pending.values())sessions.add(entry.spec.sessionId);
        const result=await preparation.yieldForForeground(async()=>{
          await cache.loadAll();
          for(const work of cache.building.values())sessions.add(work.spec.sessionId);
          for(const entry of cache.entries.values())sessions.add(entry.spec.sessionId);
          for(const id of sessions)if(store.session(id))await preparation.pause(id);
          await media.discardPendingPreparation();
          const cleanup=await cache.prune({targetBytes:0});
          for(const id of sessions)store.run('UPDATE preparation_jobs SET prepared_seconds=0,bytes=0 WHERE session=?',id);
          return cleanup;
        });
        diagnostics.record('预处理缓存','清理可重建缓存；已保留使用中及无法确认归属的文件');
        return json(res,{...preparation.snapshot(),cleanup:result});
      }
      if(p==='/api/interaction'&&req.method==='POST'){
        // Short-lived priority only; an open but idle editor does not block preparation.
        if (preparation.active && !preparation.foregroundHolds) void preparation.yieldForForeground();
        return json(res,{ok:true});
      }
      if((match=/^\/api\/sessions\/([\w-]+)\/preparation$/.exec(p))&&req.method==='POST'){
        const input=await body(req),id=match[1];if(!store.session(id))throw new Error('素材不存在或已删除。');
        if(deletingSessions.has(id)||store.deletions?.has(id))throw new Error('素材正在删除，请稍后再试。');
        if(!['selection','full','start','pause','resume'].includes(input?.action))throw new Error('请选择有效的预处理操作。');
        if(input.action==='selection'||input.action==='full')await preparation.setScope(id,input.action);
        else if(input.action==='pause')await preparation.pause(id);
        else {
          const session=store.session(id),sources=store.sources(id);
          if(session.status!=='finished'||!sources.length||sources.some(source=>source.closed!==2))throw new Error('请等待录制结束和素材整理完成后再开始预处理。');
          if(input.action==='start')await preparation.enqueue(id);else await preparation.resume(id);
        }
        return json(res,preparation.snapshot());
      }
      if((match=/^\/api\/rooms\/(\d+|(?:douyin|xiaohongshu):\d{1,20})\/(start|stop|auto|remove)$/.exec(p))&&req.method==='POST'){
        const input=await body(req);diagnostics.record('用户操作',`直播间 ${match[1]}：${{start:'手动开始录制',stop:'停止录制与监控',auto:'设置自动录制',remove:'移除监控'}[match[2]]}${match[2]==='auto'?`；启用=${input.enabled===true}`:''}`);try{await recorder.action(match[1],match[2],input);diagnostics.record('监控操作完成',`直播间 ${match[1]}：${match[2]} 已成功执行`);}catch(error){diagnostics.record(`直播间 ${match[1]} ${match[2]} 操作失败`,error,{level:'错误'});throw error;}return json(res,{ok:true});
      }
      if(await handleSettingsRoutes(request,{store,media,stylePreview,settingsSnapshot,validateCloseAction,recorder,preparation}))return;
      if(await handleMaterialRoutes(request,{store,media,preparation,deletingSessions,deleteMaterial,recorder,jobDeletion,waveform,density,linkmic}))return;
      if(p.startsWith('/api/')||p.startsWith('/internal/'))return json(res,{error:'接口不存在。'},404);
      if(!['GET','HEAD'].includes(req.method))return json(res,{error:'请求方式无效。'},405);
      const dist=path.join(appRoot,'dist');let target=path.resolve(dist,'.'+decodeURIComponent(p));
      if(!target.startsWith(dist+path.sep)&&target!==dist)return json(res,{error:'无效路径。'},403);
      if(p==='/'||!path.extname(target))target=path.join(dist,'index.html');
      return await sendFile(req,res,target);
    }catch(e){if(e.code!=='PREVIEW_CANCELLED')diagnostics.record('请求处理',e,{level:'错误'});if(!res.headersSent&&!res.destroyed)json(res,{error:e.code==='ENOENT'?'文件不存在，请检查路径或先构建界面。':e.message},e.status||400);else if(!res.writableEnded)res.destroy();}
  });
  try {
    await runtime.startup('连接本地界面服务');
    port=await listenLocal(server,port);
    port=server.address().port;recorder.bilibili.editorPort=port;
    await runtime.publish(port);
    await runtime.startup('本地界面服务已就绪',{ready:true});
  } catch(error) {return failStartup(error,server);}

  let nextTemporarySweep=0;
  const authorizePublication=(owner,uid,taskId)=>!closing&&(owner.kind==='auto'
    ?autoPost.authorizes(owner.id,uid,taskId):quickPublish.authorizes(owner.id,uid,taskId));
  const maintain=()=>{
    if(closing||store.recovery.recovering||autoUpdate.applying)return;
    void autoPost.tick()?.catch(error=>diagnostics.record('自动投稿',error,{level:'警告'}));
    void quickPublish.tick()?.catch(error=>diagnostics.record('快速发布',error,{level:'警告'}));
    refreshUploadBudget();
    if(publisher.hasWork())void publisher.tick(authorizePublication)?.catch(error=>diagnostics.record('B站投稿',error,{level:'警告'}));
    void deletionMaintenance.tick().catch(error=>{deletionMaintenance.lastError=error.message;diagnostics.record('自动清理',error,{level:'警告'});});
    if(options.compact!==false)void storage.tick().catch(error=>{storage.lastError=error.message;diagnostics.record('素材整理',error,{level:'警告'});});
    if(Date.now()>=nextTemporarySweep&&!hasRecording(store,recorder)&&!media.hasForegroundWork()){nextTemporarySweep=Date.now()+60000;void media.cleanupStaleTemporary().catch(error=>{media.temporaryCleanupError=error.message;diagnostics.record('缓存清理',error,{level:'警告'});});}
  };
  const maintenanceTimer=setInterval(maintain,5000);
  const runtimeTimer=setInterval(()=>{
    if(closing)return;
    const current=activity();if(!runtime.shouldStop(current))return;
    runtime.stopping=true;
    diagnostics.record('后台退出判定',JSON.stringify({reason:runtime.pending?'收到 '+runtime.pending+' 请求':'无后台任务且桌面心跳已失效',
      busy:current.busy,background:current.background,clients:runtime.liveClients()}),{important:true});
    void(async()=>{
      if(runtime.pending!=='restart'&&!options.noRecorder&&!await recorder.stopIdle()){runtime.stopping=false;return;}
      await app.close();
    })().catch(error=>{runtime.stopping=false;runtime.lastError=error.message;diagnostics.record('退出',error,{level:'错误'});});
  },options.runtimePollMs??1000);
  maintain();
  if(options.updatesAutoCheck??runtime.managed)updates.start();
  const timer=setInterval(()=>{
    try{
    if(closing||store.recovery.recovering)return;
    for(const s of store.all("SELECT * FROM sessions WHERE status IN ('importing','finishing')")){
      const sources=store.sources(s.id);if(sources.length&&sources.every(x=>x.closed===2))store.run("UPDATE sessions SET status='finished' WHERE id=?",s.id);
    }
    if(!publicationUnavailable()){
      media.maintainAutomaticExports();
      refreshUploadBudget();
    }
    workbenchEvents.broadcast();
    }catch(error){diagnostics.record('界面状态推送',error,{level:'错误'});}
  },1000);
  const diagnosticPoll=()=>{
    if(closing)return;
    if(!options.noRecorder)void cookieValidation.tick().catch(()=>{
      diagnostics.record('Cookie 校验','暂时未能刷新弹幕登录状态，将在后续检查时重试。',{level:'警告'});
    });
    try{
      diagnostics.rooms(recorder.rooms,{biliOnline:recorder.bilibili.online});
      diagnostics.observe('core',`B站核心：${recorder.bilibili.online?'已连接':recorder.bilibili.error||'正在连接'}`,recorder.bilibili.online?'信息':'警告');
      diagnostics.observe('activity',`后台工作：${activity().reason||'空闲'}`);
      for(const source of store.all('SELECT id,error,closed FROM sources ORDER BY rowid DESC LIMIT 16'))if(source.error)diagnostics.observe('source:'+source.id,`素材 ${source.id} 错误：${source.error}`,'错误');
      for(const job of store.all('SELECT id,status,error FROM jobs ORDER BY rowid DESC LIMIT 32'))diagnostics.observe('job:'+job.id,`导出 ${job.id}：${job.status}${job.error?'；'+job.error:''}`,job.error?'错误':'信息');
      for(const item of preparation.snapshot().items)if(['space','disk','capacity','space-check'].includes(item.reason)||item.status==='error')diagnostics.observe('preparation:'+item.session,`预处理 ${item.session}：${item.status}；原因 ${item.reason||'error'}；${item.error||''}；缓存 ${JSON.stringify(media.renderCache.snapshot())}`,['space','disk','capacity','space-check'].includes(item.reason)||item.error?'警告':'信息');
      if(runtime.quitError)diagnostics.observe('quit-error',`退出未完成：${runtime.quitError}`,'错误');
      void diagnostics.tick();
    }catch(error){diagnostics.record('运行检查',error,{level:'错误'});}
  };
  const diagnosticTimer=setInterval(diagnosticPoll,30000);diagnosticPoll();
  if(!options.noRecorder){void recorder.start().catch(e=>{recorder.bilibili.error=e.message;});}
  const close=closeAppWith({
    beginClosing:()=>{closing=true;cookieValidation.close();}, autoPost, quickPublish, publisher, timers:[timer,maintenanceTimer,runtimeTimer,diagnosticTimer],
    liveHealth,lotteries,updates,ingestor,media,recorder,linkmic,deletionMaintenance,deletingSessions,
    preparation,waveform,density,workbenchEvents,server,storage,getStartupRecovery:()=>startupRecovery,
    credentials,diagnostics,store,runtime,
  });
  app={credentials,cookieValidation,publisher,quickPublish,diagnostics,updates,store,ingestor,media,storage,waveform,density,preparation,deletionMaintenance,deletingSessions,recorder,lotteries,runtime,desktopExit,activity,server,port,root,snapshot,close};
  startupRecovery=recoverAppTasks({
    diagnostics,media,store,isClosing:()=>closing,ingestor,preparation,lotteries,options,maintain,
  });
  app.startupRecovery=startupRecovery;
  return app;
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const app=await createApp({noRecorder:process.env.NO_RECORDER==='1',onStartup:phase=>console.log(`[${new Date().toISOString()}] [启动阶段] ${phase}`)});
  const close=app.close.bind(app);
  // Only the standalone backend owns this process. After every tracked task,
  // database and server has closed, release its executable as well: unrelated
  // keep-alive handles must not hold an idle installation open indefinitely.
  app.close=async()=>{await close();process.exit(0);};
  console.log(`录播机已启动：http://127.0.0.1:${app.port}\n素材目录：${app.root}`);
  // Recovery uses the same durable shutdown as an explicit desktop quit:
  // suspend exports and stop recording before releasing this process.
  for(const event of ['SIGINT','SIGTERM'])process.on(event,()=>{
    app.diagnostics.record('后台恢复',`收到 ${event} 停止请求；保存任务状态后安全退出`,{important:true});
    void app.desktopExit.request(true).catch(error=>app.diagnostics.record('后台恢复',error,{level:'错误',important:true}));
  });
}
