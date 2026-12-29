<script setup>
import { ui } from '../shared/ui-copy.js';
import { useMaterialPages } from './use-material-pages.js';
import { useSessionEdits } from './use-session-edits.js';

import { provide, ref, shallowRef, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue';
import DanmakuOverlay from './components/DanmakuOverlay.vue';
import GiftAppearanceSettings from './components/GiftAppearanceSettings.vue';
import GiftOverlay from './components/GiftOverlay.vue';
import MessageBody from './components/MessageBody.vue';
import ExcludedMessages from './components/ExcludedMessages.vue';
import VirtualMessageList from './components/VirtualMessageList.vue';
import MessageTimeNavigator from './components/MessageTimeNavigator.vue';
import {normalizedGiftStyle} from '../shared/gifts.js';
import {normalizedDanmakuStyle} from '../shared/danmaku-style.js';
import {cacheWarningInGB,MAX_CACHE_WARNING_GB} from '../shared/cache-warning-units.js';
import {senderFilterFor} from '../shared/sender-filter.js';
import {applyMessageEdit} from '../shared/message-edits.js';
import MessageTextEditor from './components/MessageTextEditor.vue';
import LotteryPanel from './components/LotteryPanel.vue';
import {lotteryCountLabel} from '../shared/lottery-records.js';
import LinkmicOverlay from './components/LinkmicOverlay.vue';
import RecordingTimestamp from './components/RecordingTimestamp.vue';
import RecordingSettings from './components/RecordingSettings.vue';
import SettingsLayout from './components/SettingsLayout.vue';
import StorageCleanupPanel from './components/StorageCleanupPanel.vue';
import DeferredCleanupPanel from './components/DeferredCleanupPanel.vue';
import PublicationCleanupRow from './components/PublicationCleanupRow.vue';
import RecorderStatus from './components/RecorderStatus.vue';
import newYearBao from './assets/new-year-2027/bao.png';
// REMOVE_AFTER_2027_01_10: keep the theme and static mascot above.
import { useNewYearGreeting } from './use-new-year-greeting.js';
import NewYearGreeting from './components/NewYearGreeting.vue';
import WorkbenchThemePicker from './components/WorkbenchThemePicker.vue';
import WorkbenchThemeOptions from './components/WorkbenchThemeOptions.vue';
import { DEFAULT_WORKBENCH_THEME, isWorkbenchTheme } from '../shared/workbench-theme.js';
import RecordingLayout from './components/RecordingLayout.vue';
import { CAMERA_POSITIONS, normalizedRecordingStyle } from '../shared/recording-style.js';
import { TIMESTAMP_STYLES, normalizedTimestampStyle, TIMESTAMP_POSITIONS, normalizedTimestampPosition } from '../shared/timestamp-style.js';
import UpdateSettings from './components/UpdateSettings.vue';
import PlatformCredentials from './components/PlatformCredentials.vue';
import PlatformBadge from './components/PlatformBadge.vue';
import {platformLabel} from '../shared/platforms.js';
import UpdatePrompt from './components/UpdatePrompt.vue';
import WarningDialog from './components/WarningDialog.vue';
import MonitoredAnchors from './components/MonitoredAnchors.vue';
import AutoPostSettings from './components/AutoPostSettings.vue';
import QuickPublish from './components/QuickPublish.vue';
import PowerSettings from './components/PowerSettings.vue';
import DanmakuStyleSettings from './components/DanmakuStyleSettings.vue';
import { applyUpdate } from './desktop.js';
import TimelineSignals from './components/TimelineSignals.vue';
import TimelineNavigator from './components/TimelineNavigator.vue';
import TimelineMarker from './components/TimelineMarker.vue';
import RecordingTimePicker from './components/RecordingTimePicker.vue';
import TimelineScrubber from './components/TimelineScrubber.vue';
import { signalWindow, viewWindow, windowPercent, visibleRange, panWindow, zoomWindow,followWindow,signalFetchWindow } from './timeline-signals.js';
import { recordingCoverage } from './recording-coverage.js';
import { hasPreparationWork, livePreparationView, preparationAction, preparationStatus } from './preparation-state.js';
import DismissibleNotice from './components/DismissibleNotice.vue';
import appIcon from './assets/app-icon.png';
import { formatVideoTime as format, formatClipDuration, sumRangeDuration } from './video-time.js';
import { previewFrameAt, videoFrameRate } from '../shared/preview-position.js';
import { toRecordingInput } from './recording-time.js';
import { overlayWindow as makeOverlayWindow, containsOverlay } from './message-window.js';
import { isDesktop, isMacDesktop, authorPage, openAuthorPage, openStudioPage, pickExportFolder, watchPowerStrategy } from './desktop.js';
import { api } from './api.js';
import { publicationCleanupDetails, publicationRetryLabel, publicationStatus, publicationTransferLabel } from './bilibili-publication.js';
import { roomAvailable } from './room-status.js';
import { stateSync } from './state-sync.js';
import { createBackdropClickGuard } from './backdrop-click.js';
import { usePreview } from './use-preview.js';
import { useClipMarkers } from './use-clip-markers.js';
import CustomMessageEditor from './components/CustomMessageEditor.vue';
import { usePreviewLayout } from './use-preview-layout.js';
import { useMessageBrowser } from './use-message-browser.js';
import { useExportDialog } from './use-export-dialog.js';
import { useSettingsNavigation } from './use-settings-navigation.js';
import { MessageSquareText, Gift, MessagesSquare, CalendarDays, Link2, AudioLines, CircleCheck, Video, Radio, Film, Play, Pause, StepBack, StepForward, RotateCcw, Undo2, Settings, Plus, Minus, MoreHorizontal, Search, Trash2, Download, X, ChevronUp, ChevronDown, Check, AlertCircle, LoaderCircle, Target, Scissors, Pencil, Trophy, FolderOpen, Volume2, Volume1, VolumeX, Flag, Send, Expand, Shrink, Maximize, Minimize } from 'lucide-vue-next';

const state=ref({sessions:[],rooms:[],jobs:[],recorder:{online:false,error:''},dataPath:'',paths:{},preparation:{enabled:true,items:[]}} );
const recordingCameraEvents=ref([]);
const recordingStyleSummary=computed(()=>{const style=normalizedRecordingStyle(state.value.recordingStyle);return CAMERA_POSITIONS.find(p=>p.value===style.cameraPosition).label+(style.cameraPosition==='original'?'':ui.workbench.摄像头尺寸摘要(style.cameraSize));});
const timestampStyleSummary=computed(()=>TIMESTAMP_STYLES.find(style=>style.value===normalizedTimestampStyle(state.value.previewTimestampStyle)).label);
const timestampPositionSummary=computed(()=>TIMESTAMP_POSITIONS.find(position=>position.value===normalizedTimestampPosition(state.value.previewTimestampPosition)).label);
const coreStatus=computed(()=>{
  const core=state.value.recorder;
  if(core.biliOnline&&core.douyinOnline&&core.xiaohongshuOnline)return ui.workbench.录制服务就绪;
  if(core.xiaohongshuOnline)return ui.workbench.录制服务部分就绪;
  if(core.douyinOnline)return core.error?ui.workbench.B站正在恢复抖音就绪:ui.workbench.B站连接中抖音就绪;
  return core.biliOnline?ui.workbench.B站服务就绪:ui.workbench.录制服务未连接;
});
const selected=ref(null),detail=ref(null),edit=ref({revision:0,ranges:[],excluded:[],undo:[]});
const detailError=ref('');
const pages=useMaterialPages({state,api,onError:tell,onReloaded(){
  if(selected.value&&!materialSessions.value.some(item=>item.id===selected.value))resetSelection();
}});
const {materialSessions,loadingOlder,noMoreSessions,loadOlderSessions}=pages;
onBeforeUnmount(pages.close);
const roomExpanded=ref(false);
const roomUrl=ref(''),addingRoom=ref(false),notice=ref(''),noticeKind=ref('error'),connected=ref(false);
const noticeSequence=ref(0);
const { theme: themeCopy } = ui.workbench;
const choosingTheme=ref('');
// REMOVE_AFTER_2027_01_10: see live-editor/AGENTS.md.
const {showGreeting, replayEvents} = useNewYearGreeting(state);
const workbenchTheme=computed(()=>{
  const theme=choosingTheme.value||state.value.workbenchTheme;
  return isWorkbenchTheme(theme)?theme:DEFAULT_WORKBENCH_THEME;
});
watch(workbenchTheme, theme => {
  document.documentElement.dataset.workbenchTheme = theme;
}, { immediate: true });
onBeforeUnmount(() => { delete document.documentElement.dataset.workbenchTheme; });
async function setWorkbenchTheme(theme){
  if(choosingTheme.value||theme===workbenchTheme.value)return;
  choosingTheme.value=theme;
  try{
    const saved=await api('workbench-theme',{theme},{signal:AbortSignal.timeout(8000)});
    state.value.workbenchTheme=saved.theme;
  }catch(error){tell(error.message);}
  finally{choosingTheme.value='';}
}

const recoveryNoticeKey=computed(()=>{const r=state.value.recovery||{};return JSON.stringify([!!r.safeMode,!!r.recovering,r.isolatedRecords||0,!!r.coreConfigRecovered,r.error||'']);});
const roomChoice=shallowRef(null),roomChoicePlatform=ref(''),roomChoiceError=ref('');
provide('giftAppearance',computed(()=>state.value.giftAppearance));
const giftFeed=shallowRef([]);
const previewGifts=computed(()=>state.value.giftStyle?.preview===true);
const previewSC=computed(()=>state.value.giftStyle?.scPreview===true);
const giftPreviewEnabled=computed(()=>previewGifts.value||previewSC.value);
const savingPreviewGifts=ref(false);
async function setPreviewGifts(event,key='preview'){
  if(savingPreviewGifts.value)return;
  const checkbox=event.target;
  savingPreviewGifts.value=true;
  try{
    const result=await api('settings',{giftStyle:{...normalizedGiftStyle(state.value.giftStyle),[key]:checkbox.checked}});
    state.value.giftStyle=result.giftStyle;
  }catch(error){tell(error.message);}
  finally{checkbox.checked=(key==='preview'?previewGifts:previewSC).value;savingPreviewGifts.value=false;}
}
watch(()=>JSON.stringify(state.value.giftStyle),()=>{giftWindow=null;giftFeed.value=[];if(giftPreviewEnabled.value)void loadGiftOverlay();});
const showOverlay=ref(true);
watch(showOverlay,enabled=>{if(enabled)void loadOverlay();});
const roomBusyIds=ref([]);
const modal=ref(''),modalBusy=ref(false),materialDeleteError=ref('');
const modalBackdropClick=createBackdropClickGuard();
watch(modal,()=>modalBackdropClick.reset(),{flush:'sync'});
const sessionMenu=ref(null),confirmTarget=ref(null);
const anchorMenu=ref(null), autoPostAnchor=shallowRef(null), anchorMenuElement=ref(null);
let anchorModalReturnFocus=null;
const activeAnchorMenuItem=computed(()=>state.value.anchors?.find(anchor=>anchor.key===anchorMenu.value?.key));
const canConfigureAutoPost=anchor=>!!anchor?.key&&state.value.autoPost?.cookieConfigured===true;
const messageMenu=ref(null),senderFilter=ref(null);
const messageEditTarget=ref(null);
const lotteryTarget=ref(null),lotteryEditing=ref(false),lotteryLoading=ref(false),lotteryError=ref('');
let lotteryDetailRequest=0;
const senderWarning=computed(()=>senderFilter.value?.mode==='approx'?ui.workbench.打码昵称匹配提示:senderFilter.value?.mode==='name'?ui.workbench.同名用户提示:'');
const jobMenu=ref(null),jobDeleteTarget=ref(null),jobDeletePreview=shallowRef(null),jobPreviewLoading=ref(false),jobDeleteError=ref('');
const quickPublishTarget=ref(null);
const jobDeleteRecordOnly=ref(false),abandonSave=ref(false);
const retrySaveTarget=ref(null),retrySaveDirectory=ref(''),retrySaveError=ref(''),retrySavingIds=ref([]),jobRetryErrors=ref({});
const cacheWarningGBDraft=ref(null),cacheWarningBusy=ref(false),cacheWarningError=ref(''),cacheWarningDismissed=ref('');
const maxCacheWarningInputGB = Math.floor(MAX_CACHE_WARNING_GB);
const cacheWarningDisplayGB = computed(() => cacheWarningInGB(state.value.preparation?.cache?.warningGiB));
const cacheWarningKey=computed(()=>`${state.value.preparation?.cache?.warningGiB}:${state.value.preparation?.cache?.warningCycle}`);
const cacheWarningVisible=computed(()=>connected.value&&state.value.preparation?.cache?.warningDue===true&&cacheWarningDismissed.value!==cacheWarningKey.value&&!modal.value&&!sessionMenu.value&&!jobMenu.value&&!messageMenu.value&&!anchorMenu.value&&!timelineDragging.value&&!scrubbing.value);
const cookieWarningBusy=ref(false),cookieWarningError=ref(''),cookieSettingsPlatform=ref('');
const dismissedCookieWarnings=new Map();
const cookieWarning=computed(()=>state.value.credentialWarnings?.find(warning=>dismissedCookieWarnings.get(warning.platform)!==warning.generation));
const cookieWarningVisible=computed(()=>connected.value&&!!cookieWarning.value&&!cacheWarningVisible.value&&!modal.value&&!sessionMenu.value&&!jobMenu.value&&!messageMenu.value&&!anchorMenu.value&&!timelineDragging.value&&!scrubbing.value);
watch(()=>cookieWarning.value?.generation,()=>{cookieWarningError.value='';});
const preparationBusyIds=ref([]),preparationErrors=ref({}),preparationSettingsBusy=ref(false),preparationSettingsError=ref(''),preparationEnabledDraft=ref(null),livePreparationEnabledDraft=ref(null),liveFullDraft=ref(null);
const closeActionBusy=ref(false),closeActionError=ref(''),closeActionDraft=ref(null);
const danmakuPreference=ref(true),bottomTab=ref('clips');
const {enlarged,fullscreen,fullPanel,idle,mode:previewMode,stage,stageSize,resizing,wake,toggleFull,exitView,
  editorScroll,clipPanels,viewingClips,updateClipView,jumpToClips,scrollFromPlayer,
  startResize,moveResize,endResize,resizeBy,resetSize}=usePreviewLayout({state,selected,api,tell,bottomTab});
const danmakuVisible=computed(()=>!!selected.value&&(fullscreen.value?fullPanel.value:danmakuPreference.value));
watch(selected,()=>{danmakuPreference.value=true;},{flush:'sync'});
const pendingCleanup=computed(()=>(state.value.pendingCleanup||[]).map(item=>({...item,task:state.value.deletions?.find(task=>task.id===item.id)})));
const cleanupAfterPublication=computed(()=>new Set(pendingCleanup.value.filter(item=>item.waitingForPublication).map(item=>item.id)));
const cleanupPublicationDetails=computed(()=>publicationCleanupDetails(cleanupAfterPublication.value,state.value.autoPost?.jobs,state.value.quickPublish));
const batchCandidates=computed(()=>pendingCleanup.value.filter(item=>!item.waitingForPublication&&!item.invalidReceipt));
const storageCleanupRevision = computed(() => JSON.stringify([
  state.value.pendingCleanup?.map(({ id }) => id) ?? [], state.value.retainedCleanup ?? [],
]));
const requestedDeletions=new Map();
function cleanupLabel(item){const task=item.task;if(!task)return item.canKeep?ui.workbench.有文件已保留:item.purge_error?ui.workbench.等待重试:ui.workbench.等待清理;const count=task.total?`（${task.completed}/${task.total}）`:'';return ({resources:ui.workbench.正在释放占用,checking:ui.workbench.正在核对文件,files:ui.workbench.正在清理文件,cache:ui.workbench.正在清理缓存,temporary:ui.workbench.正在清理临时文件,records:ui.workbench.正在清理记录,waiting:ui.workbench.等待占用释放随后自动重试})[task.phase]+count;}
const selectionReady=computed(()=>!!selected.value&&detail.value?.id===selected.value);
const editor=useSessionEdits({selected,selectionReady,edit,api,tell:message=>tell(message,'edit-error'),selectionVersion:()=>selectionGeneration});
const {unsavedEdit,editConflict,saving,save,excluded,lastExcludedId}=editor;
watch([unsavedEdit,modal],([pending,dialog])=>{
  if(!pending&&!dialog&&noticeKind.value==='edit-error')notice.value='';
});

const confirmation=computed(()=>['remove-room','delete-session','delete-job'].includes(modal.value));
const jobMenuTarget=computed(()=>visibleJobs.value.find(job=>job.id===jobMenu.value?.id));
const retrySaveJob=computed(()=>state.value.jobs.find(job=>job.id===retrySaveTarget.value?.id));
const retrySaveBlock=computed(()=>retrySaveReason(retrySaveJob.value));
const retrySaveCategory=computed(()=>retrySaveTarget.value?.scope==='full'?'完整素材':'导出片段');
const jobDeleteBlock=computed(()=>{
  if(modal.value!=='delete-job')return '';
  const job=visibleJobs.value.find(job=>job.id===jobDeleteTarget.value?.id)||jobDeleteTarget.value;
  if(abandonSave.value)return job?.status==='save_failed'?'':ui.workbench.该任务当前不需要重试保存;
  const blocked=jobRemovalBlock(job);if(blocked)return blocked;
  if(jobDeleteRecordOnly.value)return '';
  if(jobPreviewLoading.value)return ui.workbench.正在核对导出文件;
  if(!jobDeletePreview.value)return ui.workbench.请先核对该任务对应的导出文件;
  return jobDeletePreview.value.blocked?(jobDeletePreview.value.reason||ui.workbench.该任务暂时无法删除):'';
});
const deleteBlock=computed(()=>{
  if(modal.value!=='delete-session'||!confirmTarget.value)return '';
  const s=[...materialSessions.value,...pendingCleanup.value].find(s=>s.id===confirmTarget.value.id);
  if(!s)return ui.workbench.素材已被永久删除;
  if(s.status!=='finished')return ui.workbench.录制中禁止删除;
  if(s.publicationCleanupEligible)return '';
  if(state.value.jobs.some(j=>j.session===s.id&&j.status==='save_failed'))return ui.workbench.待保存成片阻止删除;
  if(s.archive_status==='running'||state.value.jobs.some(j=>j.session===s.id&&['queued','running','finalizing','saving','cancelling'].includes(j.status)))return ui.workbench.素材使用中禁止删除;
  return '';
});
const confirmAfterPublication=computed(()=>modal.value==='delete-session' &&
  materialSessions.value.some(s=>s.id===confirmTarget.value?.id && s.publicationCleanupEligible));
const modalTitle=computed(()=>({settings:ui.workbench.设置,'auto-post':ui.autoPost.设置,'quick-publish':ui.autoPost.快速投稿,'edit-message':ui.workbench.编辑文本,'custom-message':customTarget.value?.message?'编辑自定义弹幕':'添加弹幕',lottery:lotteryEditing.value?ui.workbench.编辑奖品备注:ui.workbench.天选时刻中奖名单,'danmaku-style':ui.workbench.调整弹幕样式,'gift-appearance':'礼物样式','recording-style':ui.workbench.调整录制样式,'cookie-management':ui.common.Cookie管理,'xiaohongshu-cookie-notice':ui.credentials.小红书采集提示标题,export:exportScope.value==='full'?ui.workbench.导出完整素材:ui.workbench.导出选段,'choose-room':ui.workbench.选择主播,'remove-room':ui.common.移除监控主播,'delete-session':ui.workbench.删除已录制素材,'delete-job':abandonSave.value?ui.workbench.放弃这次导出:ui.workbench.删除导出任务,'retry-save':ui.workbench.更换保存位置})[modal.value]||'');
const activeSession=computed(()=>materialSessions.value.find(s=>s.id===selected.value)||detail.value);
const preparationEnabled=computed(()=>state.value.preparation?.enabled!==false);
const livePreparationEnabled=computed(()=>state.value.preparation?.liveEnabled===true);
const selectedPreparation=computed(()=>preparationFor(selected.value));
const selectedLivePreparation=computed(()=>livePreparationView(activeSession.value,state.value.preparation,selectedPreparation.value));
const menuPreparation=computed(()=>preparationFor(sessionMenu.value?.session.id));
const menuPreparationAction=computed(()=>preparationAction(menuPreparation.value));
const menuScopeAction=computed(()=>menuPreparation.value?.scope==='full'?'selection':'full');
const selectedPreparationAction=computed(()=>preparationAction(selectedPreparation.value));
const selectedPreparationBlock=computed(()=>preparationActionBlock(activeSession.value));
const preparationExpanded=computed(()=>selectedLivePreparation.value?.active||['queued','preparing','waiting','paused','error'].includes(selectedPreparation.value?.status)||!!preparationErrors.value[selected.value]||!!selectedPreparation.value?.error);
const duration=computed(()=>activeSession.value?.duration||0);
const coverage=computed(()=>recordingCoverage(detail.value?.sources,duration.value));
const timelineAutoFollow=ref(true),activeMarker=ref(null);
const timelineWindow=ref(null),signals=shallowRef(null),signalsLoading=ref(false),signalsError=ref('');
const timelineDragging=ref(false);
const viewport=computed(()=>viewWindow(duration.value,timelineWindow.value));
const viewSpan=computed(()=>viewport.value.to-viewport.value.from);
const visibleRanges=computed(()=>edit.value.ranges.map((range,index)=>({range,index,view:visibleRange(range,viewport.value.from,viewport.value.to)})).filter(item=>item.view));
const visibleGaps=computed(()=>coverage.value.gaps.map(gap=>({gap,view:visibleRange(gap,viewport.value.from,viewport.value.to)})).filter(item=>item.view));
const draftView=computed(()=>draftStart.value!==null&&draftEnd.value!==null?visibleRange({start:draftStart.value,end:draftEnd.value},viewport.value.from,viewport.value.to):null);
function frameRateAt(time){return videoFrameRate(previewFrameAt(detail.value?.sources||[],time).source?.metadata?.fps);}
const fps=computed(()=>frameRateAt(position.value));
const highlighted=computed(()=>new Set(edit.value.highlighted||[]));
const visibleDanmaku=shallowRef(new Set());
const previewGiftEvents = computed(() => giftFeed.value.filter(gift => !excluded.value.has(gift.id)));
const visibleGiftIds = shallowRef(new Set());
function isCurrentMessage(message) {
  if (message.type === 'd') return visibleDanmaku.value.has(message.id);
  if (message.type === 'lottery') return Math.abs(message.time - position.value) < 1;
  return giftPreviewEnabled.value&&visibleGiftIds.value.has(message.id);
}
const mergedMessages=computed(()=>[
  ...(!showGiftList.value||searching.value?messages.value.map(m=>applyMessageEdit(m,edit.value.messageEdits)):[]),
  ...(showGiftList.value||searching.value?[...giftRows.value,...lotteryRows.value]:[]),
].sort((a,b)=>a.time-b.time||(feedKey(a)<feedKey(b)?-1:feedKey(a)>feedKey(b)?1:0)));
const visibleMessages=computed(()=>mergedMessages.value.filter(row=>Number.isFinite(row.time)&&
  (scrubbing.value||row.time>=messageRange.value.from&&row.time<=messageRange.value.to)));
const overlayFeed=shallowRef([]);
let overlayBusy=false, overlayWindow=null;
const jobHistory=ref([]), jobHistoryCursor=ref(0), loadingJobHistory=ref(false);
const visibleJobs=computed(()=>{
  const seen=new Set(state.value.jobs.map(job=>job.id));
  return [...state.value.jobs,...jobHistory.value.filter(job=>!seen.has(job.id))];
});
const myJobs=computed(()=>visibleJobs.value.filter(job=>job.session===selected.value).sort((a,b)=>String(b.created||'').localeCompare(String(a.created||''))));
const autoPostJobs=computed(()=>selected.value?(state.value.autoPost?.jobs||[]).filter(job=>job.session===selected.value):[]);
const retryClock = ref(Date.now());
watch(() => autoPostJobs.value.some(job => job.retry && !job.retry.offline && job.transfer?.state !== 'paused'),
  (counting, _, onCleanup) => {
    if (!counting) return;
    retryClock.value = Date.now();
    const timer = setInterval(() => { retryClock.value = Date.now(); }, 1000);
    onCleanup(() => clearInterval(timer));
  }, { immediate:true });
const retryAutoPostIds=ref([]);
const quickPublications=computed(()=>new Map((state.value.quickPublish||[]).map(posting=>[posting.exportJobId,posting])));

function canQuickPublish(job){
  return state.value.autoPost?.cookieConfigured===true&&job?.status==='done'&&job.autoPostExport!==true&&!!(job.file||job.danmaku_file);
}
async function openQuickPublish(job){
  if(!canQuickPublish(job)||modal.value||modalBusy.value)return;
  closeContext();
  quickPublishTarget.value=job.id;
  modal.value='quick-publish';
  await nextTick();
  document.querySelector('.modal .close-modal')?.focus({preventScroll:true});
}
async function copyPublicationDiagnostic(job) {
  const summary = [
    `房间 ${job.room || '未知'}`,
    `录像 ${job.session}`,
    job.exportJob && `导出 ${job.exportJob}`,
    publicationStatus(job.stage || job.status),
    job.error,
    job.bvid || job.aid,
  ].filter(Boolean).join('\n');
  try {
    await navigator.clipboard.writeText(summary);
    tell('已复制投稿诊断', 'success');
  } catch {
    tell('暂时无法写入剪贴板，请在运行日志中查看投稿诊断。');
  }
}
async function retryAutoPost(job){
  if(retryAutoPostIds.value.includes(job.session))return;
  retryAutoPostIds.value.push(job.session);
  try{
    await api(`auto-post/${encodeURIComponent(job.session)}/retry`,{});
    await refresh();
  }catch(error){tell(error.message);}
  finally{retryAutoPostIds.value=retryAutoPostIds.value.filter(id=>id!==job.session);}
}
async function loadJobHistory(){
  const id=selected.value,version=selectionGeneration;
  if(!id||loadingJobHistory.value)return;
  loadingJobHistory.value=true;
  try{
    const result=await api(`sessions/${id}/export-history?before=${jobHistoryCursor.value}`);
    if(selected.value!==id||version!==selectionGeneration)return;
    jobHistory.value.push(...result.jobs);
    jobHistoryCursor.value=result.next;
  }catch(error){if(selected.value===id&&version===selectionGeneration)tell(error.message);}
  finally{if(selected.value===id&&version===selectionGeneration)loadingJobHistory.value=false;}
}
function resetJobHistory(){
  jobHistory.value=[];jobHistoryCursor.value=0;loadingJobHistory.value=false;
}
const selectedRanges=computed(()=>edit.value.ranges.filter(r=>r.selected!==false));
const allRangesSelected=computed(()=>edit.value.ranges.length>0&&selectedRanges.value.length===edit.value.ranges.length);
const rangeDuration=computed(()=>sumRangeDuration(selectedRanges.value));
const canPreview=computed(()=>selectionReady.value&&duration.value>0.1);
const {
  video, previewUrl, position, previewBase, isPlaying, loading, previewEnded, scrubbing, scrubCanvas, scrubFrame, scrubGap,
  previewVolume, previewMuted, previewSlider, previewVolumeOpen, setPreviewVolume, togglePreviewMute,
  openPreviewVolume, leavePreviewVolume, previewVolumeDown, previewVolumeUp,
  playFrom, playNext, pausePreview, togglePlay, played, loaded, paused, failed, waiting, updateTime, step, returnToLatest, ended,
  startScrub, moveScrub, commitScrub, cancelScrub, disposePreview, invalidatePreview, releasePagePreview
}=usePreview({
  selected, detail, duration, canPreview, fps, tell, loadOverlay
});
const {
  positionMode, startText, endText, startDateText, endDateText, startMarked, endMarked, marksComplete,
  draftStart, draftEnd, draftDuration, clockBounds, canUseRecordingTime, markerError,
  readMark, inputMark, setPositionMode, commitMark, setMark, placeMarker, clearMark, recordingMarkTime, recordingInitial, dragMark, previewMark, clearDraftMarks
}=useClipMarkers({
  selected, detail, activeSession, selectionReady, duration, canPreview,
  position, frameRateAt, playFrom, tell
});
const {
  query, messages, giftRows, lotteryRows, showGiftList, followMessages, messageList, feedKey,
  messagePage, messageLoading, messageFollowPaused, messageBrowseTime, messageRange,
  searching, searchChat, searchGifts, emptySearch, searchPattern, followMessageList, activeSenderFilter,
  pauseMessageFollow, manualMessageScroll, syncMessageBrowseTime, jumpMessages, resumeMessageFollow,
  startMessageNavigation, previewMessageNavigation, stopMessageDrag, shouldFollowPlayback,
  loadMessages, loadMessagePage, searchChanged, changeGiftList, clearMessageSearch,
  resetMessageKey, invalidateFeed, cancelPendingFollow, finishMessageScrub, closeMessageBrowser
}=useMessageBrowser({
  selected, selectionReady, selectionVersion:()=>selectionGeneration, duration, position, scrubbing,
  danmakuVisible, messageMenu, modal, modalBusy, senderFilter, lotteryTarget, lotteryEditing,
  refreshLotteryDetail, tell, visibleMessages
});
const {
  exportMode, exportGifts, exportSC, exportDirectory, savedExportDirectory, exportScope, exportTarget,
  exportRanges, exportExcluded, versionDescription, exportCategory, exportDuration, exportBlock,
  fullExportBlock, openExport, openFullExport, browseFolder, commitExportDirectory, openFolder, exportClip
}=useExportDialog({
  state, selected, selectedRanges, activeSession, edit, editor, selectionReady, modal, modalBusy, tell, refresh, closeContext
});
const {
  settingsTab, openSettingsSection, openSettings, openCleanup, openPowerStrategySettings, openUpdateSettings, openAbout
}=useSettingsNavigation({
  state, modal, savedExportDirectory, exportDirectory, closeActionError
});
const powerStrategy = ref(null);
const dismissedPowerActivation = ref(false);
let stopWatchingPowerStrategy;
onMounted(() => {
  stopWatchingPowerStrategy = watchPowerStrategy(state => {
    if (!state.enabled || state.hasTargets === false) dismissedPowerActivation.value = false;
    powerStrategy.value = state;
  });
});
onBeforeUnmount(() => stopWatchingPowerStrategy?.());
let messageTimer,signalsTimer,noticeTimer,detailBusy=false,detailRefreshedAt=0,selectionGeneration=0;
let overlayRequest=0,signalRequest=0,signalController=null,lastSignalKey='',lastSignalAt=0;
let windowSignalTimer=null,lastWindowRequestAt=0,disposing=false;
let jobPreviewRequest=0;


function materialPeople(session,kind){const names=[...new Set((session.monitoring||[]).filter(entry=>(entry.kind==='guest'?'guest':'self')===kind).map(entry=>entry.name).filter(Boolean))];return names.join('、')||(kind==='guest'?'':session.hostName||'');}
function date(text){return new Date(text).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',timeZone:'Asia/Shanghai'});}
function categoryPath(root,category){const raw=String(root||''),value=raw.replace(/[\\/]+$/,'');return raw?value+(raw.startsWith('/')?'/':'\\')+category:category;}
function formatBytes(bytes,base=1024){const size=Math.max(0,Number(bytes)||0);if(size<base)return size+ui.workbench.字节;const units=['KB','MB','GB','TB'],power=Math.min(4,Math.floor(Math.log(size)/Math.log(base)));return (size/base**power).toFixed(1)+' '+units[power-1];}
function closeModal(){if(modalBusy.value)return;if(['danmaku-style','recording-style','gift-appearance','cookie-management'].includes(modal.value)){const selector=modal.value==='gift-appearance'?'.open-gift-appearance':modal.value==='cookie-management'?'.open-cookie-management':modal.value==='danmaku-style'?'.open-danmaku-style':'.open-recording-style';modal.value='settings';void nextTick(()=>document.querySelector(selector)?.focus());return;}const kind=modal.value,messageId=kind==='edit-message'?messageEditTarget.value?.message.id:kind==='lottery'?lotteryTarget.value?.record.id:null,jobId=kind==='delete-job'?jobDeleteTarget.value?.id:kind==='retry-save'?retrySaveTarget.value?.id:kind==='quick-publish'?quickPublishTarget.value:null;modal.value='';if(kind==='custom-message')customTarget.value=null;if(kind==='quick-publish')quickPublishTarget.value=null;if(kind==='auto-post'){autoPostAnchor.value=null;restoreAnchorFocus();}if(kind==='remove-room')restoreAnchorFocus();if(kind==='choose-room'){roomChoice.value=null;roomChoicePlatform.value='';roomChoiceError.value='';void nextTick(()=>document.querySelector('.room-form input')?.focus());}if(kind==='delete-job'){jobPreviewRequest++;jobPreviewLoading.value=false;jobDeleteTarget.value=null;jobDeletePreview.value=null;}if(kind==='retry-save'){retrySaveTarget.value=null;retrySaveError.value='';}if(kind==='lottery'){lotteryDetailRequest++;lotteryLoading.value=false;lotteryTarget.value=null;lotteryError.value='';if(messageId)void nextTick(()=>document.getElementById('danmaku-'+messageId)?.querySelector('.lottery-open')?.focus());}if(kind==='edit-message'){messageEditTarget.value=null;if(messageId)void nextTick(()=>document.getElementById('danmaku-'+messageId)?.querySelector('.message-more')?.focus());}if(jobId)void nextTick(()=>focusJob(jobId));}
function dismissModalFromBackdrop(event){if(modalBackdropClick.click(event))closeModal();}
function preparationFor(id){return state.value.preparation?.items?.find(item=>item.session===id);}
function preparationActionLabel(entry,context=false){
  if(preparationAction(entry)==='full')return ui.workbench.更新预处理缓存;
  if(preparationAction(entry)==='pause')return context?ui.workbench.暂停后台预处理:ui.workbench.暂停;
  if(entry?.status==='error')return context?ui.workbench.重试后台预处理:ui.workbench.重试;
  return context?ui.workbench.继续后台预处理:ui.workbench.继续;
}
function preparationProgress(entry){const total=Number(entry?.totalSeconds)||0;return total>0?Math.max(0,Math.min(1,(Number(entry?.preparedSeconds)||0)/total)):entry?.status==='ready'?1:0;}
function preparationReason(entry){
  if(entry?.status==='exported')return entry.reason==='edited'?ui.workbench.已保留旧成片:ui.workbench.整场已导出说明;
  if(entry?.status==='ready')return '';
  if(!preparationEnabled.value)return ui.workbench.自动预处理已关闭请在设置中开启;
  if(['space','disk','capacity','space-check'].includes(entry?.reason))return entry.error||ui.workbench.预处理空间检查未通过可重试;
  if(entry?.status==='error')return entry.error||ui.workbench.预处理暂未完成可稍后重试;
  if(entry?.status==='preparing')return ui.workbench.预处理可暂停说明;
  const reasons={recording:ui.workbench.正在录制空闲后继续,connection:ui.workbench.等待录制核心连接,preview:ui.workbench.播放优先预览结束后继续,export:ui.workbench.正在导出完成后继续,indexing:ui.workbench.素材正在整理完成后继续,compaction:ui.workbench.素材正在整理完成后继续,source:ui.workbench.素材尚未准备好稍后继续,space:ui.workbench.磁盘可用空间不足腾出空间后继续,disabled:ui.workbench.自动预处理已关闭请在设置中开启,foreground:ui.workbench.当前操作优先空闲后继续,idle:ui.workbench.等待空闲后开始,user:ui.workbench.已手动暂停可随时继续};
  return reasons[entry?.reason]||(['queued','waiting'].includes(entry?.status)?ui.workbench.等待后台空闲:entry?.status==='paused'?ui.workbench.已手动暂停可随时继续:'');
}
function preparationActionBlock(session,action=preparationAction(preparationFor(session?.id))){
  const current=materialSessions.value.find(item=>item.id===session?.id);
  if(!current)return ui.workbench.素材已被删除;
  if(preparationSettingsBusy.value||preparationBusyIds.value.includes(current.id))return ui.workbench.正在更新预处理状态;
  if(action==='selection')return '';
  if(action!=='pause'&&!preparationEnabled.value)return ui.workbench.请在设置中开启后台预处理;
  if(action==='full')return '';
  if(current.status!=='finished')return ui.workbench.录制或整理完成后可开始后台预处理;
  return current.duration>0?'':ui.workbench.这份素材暂时没有可预处理的画面;
}
function applyPreparation(value){if(value&&typeof value.enabled==='boolean'&&Array.isArray(value.items))state.value.preparation=value;}
async function updatePreparationSettings(values){
  if(preparationSettingsBusy.value)return;preparationSettingsBusy.value=true;preparationEnabledDraft.value=values.enabled??null;livePreparationEnabledDraft.value=values.liveEnabled??null;liveFullDraft.value=values.liveFullWhenEmpty??null;preparationSettingsError.value='';
  try{const result=await api('preparation/settings',values);if(disposing)return;applyPreparation(result);if(values.cacheWarningEnabled===true)cacheWarningDismissed.value='';await refresh();}
  catch(e){if(!disposing)preparationSettingsError.value=e.message;}
  finally{preparationSettingsBusy.value=false;preparationEnabledDraft.value=null;livePreparationEnabledDraft.value=null;liveFullDraft.value=null;}
}
async function saveCacheWarningGB(input) {
  const value = input.valueAsNumber;
  if (value === cacheWarningDisplayGB.value) {
    cacheWarningGBDraft.value = null;
    return;
  }
  if (!Number.isInteger(value) || value < 1 || value > maxCacheWarningInputGB) {
    preparationSettingsError.value = ui.cacheWarning.阈值无效;
  } else {
    await updatePreparationSettings({ cacheWarningGB: value });
  }
  cacheWarningGBDraft.value = null;
}
async function acknowledgeCacheWarning(manage=false){
  if(cacheWarningBusy.value)return;cacheWarningBusy.value=true;cacheWarningError.value='';
  const {warningCycle:cycle,warningGiB:thresholdGiB}=state.value.preparation.cache;
  try{
    const result=await api('preparation/cache/acknowledge',{cycle,thresholdGiB});
    if(disposing)return;applyPreparation(result);
    if(result.cache?.warningAcknowledged&&result.cache.warningCycle===cycle&&result.cache.warningGiB===thresholdGiB)cacheWarningDismissed.value=`${thresholdGiB}:${cycle}`;
    await nextTick();
    if(manage)await openSettingsSection('.cache-settings', { group: 'advanced', focus: '.cache-settings button' });
  }catch(error){if(!disposing)cacheWarningError.value=error.message;}
  finally{cacheWarningBusy.value=false;}
}
async function acknowledgeCookieWarning(manage=false){
  if(cookieWarningBusy.value||!cookieWarning.value)return;
  const {platform,generation}=cookieWarning.value;
  cookieWarningBusy.value=true;
  cookieWarningError.value='';
  try{
    await api(`platform-credentials/${platform}/acknowledge`,{generation});
    if(disposing)return;
    dismissedCookieWarnings.set(platform,generation);
    state.value.credentialWarnings=state.value.credentialWarnings?.filter(warning=>warning.platform!==platform||warning.generation!==generation);
    if(manage){
      openSettings('advanced');
      cookieSettingsPlatform.value=platform;
      modal.value='cookie-management';
    }
  }catch(error){if(!disposing)cookieWarningError.value=error.message;}
  finally{cookieWarningBusy.value=false;}
}
async function clearPreparationCache(){
  if(preparationSettingsBusy.value)return;preparationSettingsBusy.value=true;preparationSettingsError.value='';
  try{applyPreparation(await api('preparation/cache/clear',{}));tell(ui.workbench.缓存清理成功,'success');}
  catch(e){preparationSettingsError.value=e.message;}finally{preparationSettingsBusy.value=false;}
}
function setPreparationEnabled(enabled){return updatePreparationSettings({enabled});}
function setLivePreparationEnabled(liveEnabled){return updatePreparationSettings({liveEnabled});}
async function actPreparation(session,action=preparationAction(preparationFor(session?.id))){
  if(!action)return;
  const blocked=preparationActionBlock(session,action);
  if(blocked){tell(blocked);return;}
  const id=session.id;
  closeContext();preparationBusyIds.value.push(id);delete preparationErrors.value[id];
  try{const result=await api(`sessions/${encodeURIComponent(id)}/preparation`,{action});if(disposing)return;applyPreparation(result);await refresh();}
  catch(e){if(!disposing){preparationErrors.value[id]=e.message;tell(e.message);}}
  finally{preparationBusyIds.value=preparationBusyIds.value.filter(value=>value!==id);}
}
function timelinePercent(time){return windowPercent(time,viewport.value.from,viewport.value.to);}
function inViewport(time){return time!==null&&Number.isFinite(time)&&time>=viewport.value.from-.001&&time<=viewport.value.to+.001;}
function rangeStyle(range){return {left:range.left+'%',width:range.width+'%'};}
function setTimelineWindow(window){if(window===null&&timelineWindow.value===null)return;if(window&&timelineWindow.value&&window.from===timelineWindow.value.from&&window.to===timelineWindow.value.to)return;timelineWindow.value=window;}
function focusTimeline(){if(canPreview.value){timelineAutoFollow.value=true;setTimelineWindow(followWindow(duration.value,signalWindow(duration.value,position.value),position.value,true));}}
function zoomTimeline(factor){if(canPreview.value)setTimelineWindow(zoomWindow(duration.value,timelineWindow.value,position.value,factor));}
function panTimeline(from){if(canPreview.value){timelineAutoFollow.value=false;setTimelineWindow(panWindow(duration.value,timelineWindow.value,from));}}
function returnToPosition(){timelineAutoFollow.value=true;if(canPreview.value&&timelineWindow.value)setTimelineWindow(followWindow(duration.value,timelineWindow.value,position.value,true));}
function queueWindowSignals(immediate=false){
  clearTimeout(windowSignalTimer);windowSignalTimer=null;
  if(disposing)return;
  const delay=immediate?0:Math.max(0,180-(Date.now()-lastWindowRequestAt));
  if(delay){windowSignalTimer=setTimeout(()=>queueWindowSignals(true),delay);return;}
  lastWindowRequestAt=Date.now();void loadSignals();
}
function endTimelineDrag(){activeMarker.value=null;scrubbing.value=false;timelineDragging.value=false;queueWindowSignals(true);}
function resetTimelineNavigation(){clearTimeout(windowSignalTimer);windowSignalTimer=null;timelineDragging.value=false;timelineAutoFollow.value=true;activeMarker.value=null;timelineWindow.value=null;}
function invalidateMessages(){invalidateFeed();overlayRequest++;overlayBusy=false;overlayWindow=null;}
let pendingSignalKey='';
function invalidateSignals(clear=false){signalRequest++;signalController?.abort();signalController=null;signalsLoading.value=false;lastSignalKey='';if(clear){pendingSignalKey='';signals.value=null;signalsError.value='';}}
async function loadSignals(force=false){
  if(disposing||!selectionReady.value||duration.value<=0||document.hidden||(!force&&timelineDragging.value))return;
  const id=selected.value,{from,to}=signalFetchWindow(duration.value,timelineWindow.value),key=`${id}:${from}:${to}`;
  const audio=signals.value?.audio,settled=audio&&audio.status!=='pending'&&audio.status!=='processing'&&!audio.bins?.some(bin=>bin.state==='pending')&&signals.value?.density?.status!=='building';
  if(signalsLoading.value&&key===pendingSignalKey)return;
  if(!force&&key===lastSignalKey&&settled&&(activeSession.value?.status==='finished'||Date.now()-lastSignalAt<2500))return;
  pendingSignalKey=key;
  invalidateSignals();const request=signalRequest,version=selectionGeneration,controller=new AbortController();signalController=controller;signalsLoading.value=true;
  try{const response=await fetch(`/api/sessions/${id}/signals?from=${from}&to=${to}&bins=600`,{signal:controller.signal});const result=await response.json();if(!response.ok)throw new Error(result.error||ui.workbench.读取时间轴信号失败);if(request!==signalRequest||version!==selectionGeneration||selected.value!==id)return;signals.value=result;signalsError.value='';lastSignalKey=key;lastSignalAt=Date.now();}
  catch(e){if(request===signalRequest&&e.name!=='AbortError')signalsError.value=e.message;}
  finally{if(request===signalRequest){signalsLoading.value=false;signalController=null;}}
}
function signalsVisibility(){if(document.hidden){clearTimeout(windowSignalTimer);windowSignalTimer=null;invalidateSignals();}else void loadSignals(true);}

function resetSelection(){
  detailError.value='';resetJobHistory();disposePreview();selectionGeneration++;invalidatePreview();senderFilter.value=null;selected.value=null;detail.value=null;
  invalidateMessages();invalidateSignals(true);resetTimelineNavigation();pausePreview();
  previewUrl.value='';loading.value=false;previewEnded.value=false;previewBase.value=0;scrubbing.value=false;
  edit.value={revision:0,ranges:[],excluded:[],undo:[]};messages.value=[];giftRows.value=[];lotteryRows.value=[];giftFeed.value=[];overlayFeed.value=[];position.value=0;
  clearDraftMarks();
}
async function notifyCleanupFinished(id, request, retained) {
  request.notifying=true;
  const result = await api('sessions/'+id+'/cleanup-result').catch(() => null);
  if(requestedDeletions.get(id)!==request)return;
  requestedDeletions.delete(id);
  const {title}=request;
  const message = result?.deferredFiles>0 ? ui.workbench.素材原盘待补清(title,result.deferredFiles) :
    result?.filesPreserved ? ui.workbench.已结束单条清理任务(title) :
    retained ? ui.workbench.清理结束已保留文件 : result?.storageChanged ? ui.workbench.原存储位置已变化清理任务已结束 :
    result ? ui.workbench.素材清理完成(title) : ui.workbench.清理任务已结束;
  tell(message, 'success');
}
function applyState(value){
  state.value=value;
  const reloadingPages=pages.acceptState(value);
  if(selected.value&&(value.pendingCleanup?.some(s=>s.id===selected.value && !s.waitingForPublication)||
    !reloadingPages&&!materialSessions.value.some(s=>s.id===selected.value)))resetSelection();
  for(const [id,request] of requestedDeletions){
    if(!request.notifying&&!value.sessions.some(s=>s.id===id)&&!value.pendingCleanup?.some(s=>s.id===id)&&!value.deletions?.some(s=>s.id===id)){
      void notifyCleanupFinished(id, request, value.retainedCleanup?.some(item=>item.session===id));
    }
  }
}
function closeContext(){
  sessionMenu.value=null;jobMenu.value=null;messageMenu.value=null;anchorMenu.value=null;
}
async function showAnchorContext(event,anchor){
  if(modal.value||modalBusy.value)return;
  const target=event.currentTarget;
  const trigger=target.closest('.monitored-anchor')?.querySelector('.anchor-menu-trigger');
  if(event.type==='click'&&target===trigger&&anchorMenu.value?.key===anchor.key){
    closeAnchorContextWithFocus();
    return;
  }
  const rect=(trigger||target).getBoundingClientRect();
  closeContext();
  anchorMenu.value={key:anchor.key,trigger,x:event.clientX||rect.left,y:event.clientY||rect.bottom};
  await nextTick();
  const menu=anchorMenuElement.value;
  if(!menu||anchorMenu.value?.key!==anchor.key)return;
  const bounds=menu.getBoundingClientRect();
  anchorMenu.value.x=Math.max(8,Math.min(anchorMenu.value.x,window.innerWidth-bounds.width-8));
  anchorMenu.value.y=Math.max(8,Math.min(anchorMenu.value.y,window.innerHeight-bounds.height-8));
  (menu.querySelector('button:not(:disabled)')||menu).focus({preventScroll:true});
}
function closeAnchorContextWithFocus(){
  const trigger=anchorMenu.value?.trigger;
  closeContext();
  trigger?.focus({preventScroll:true});
}
function restoreAnchorFocus(){
  const trigger=anchorModalReturnFocus;
  anchorModalReturnFocus=null;
  if(trigger)void nextTick(()=>trigger.focus({preventScroll:true}));
}
async function openAutoPostSettings(anchor){
  if(!canConfigureAutoPost(anchor))return;
  anchorModalReturnFocus=anchorMenu.value?.trigger;
  closeContext();
  autoPostAnchor.value=anchor;
  modal.value='auto-post';
  await nextTick();
  document.querySelector('.modal .close-modal')?.focus({preventScroll:true});
}
function saveAutoPostSettings(){
  closeModal();
  tell(ui.autoPost.已保存,'success');
  void refresh();
}
async function showMessageContext(event,message){
  if(modal.value)return;
  pauseMessageFollow();closeContext();const rect=event.currentTarget.getBoundingClientRect();
  messageMenu.value={message,x:event.clientX||rect.left,y:event.clientY||rect.bottom};await nextTick();const menu=document.querySelector('.message-context');if(!menu||!messageMenu.value)return;
  const bounds=menu.getBoundingClientRect();messageMenu.value.x=Math.max(8,Math.min(messageMenu.value.x,innerWidth-bounds.width-8));messageMenu.value.y=Math.max(8,Math.min(messageMenu.value.y,innerHeight-bounds.height-8));menu.querySelector('button:not(:disabled)')?.focus();
}
function filterSender(message){const filter=senderFilterFor(message);closeContext();if(!filter)return;senderFilter.value=filter;showGiftList.value=false;query.value='';searchChanged();}
function clearSenderFilter(){senderFilter.value=null;searchChanged();}
async function toggleHighlight(message){if(saving.value||message.type!=='d')return;closeContext();const marked=new Set(edit.value.highlighted||[]);if(marked.has(message.id))marked.delete(message.id);else marked.add(message.id);edit.value.highlighted=[...marked];await save();}
async function openLottery(message,editing=false){
  if(!selectionReady.value||message.type!=='lottery')return;
  closeContext();lotteryTarget.value={session:selected.value,version:selectionGeneration,record:message};lotteryEditing.value=editing;lotteryError.value='';modal.value='lottery';
  await refreshLotteryDetail();
}
async function refreshLotteryDetail(){
  const target=lotteryTarget.value;if(!target||lotteryLoading.value)return;const request=++lotteryDetailRequest;lotteryLoading.value=true;lotteryError.value='';
  try{const record=await api(`sessions/${target.session}/lotteries/${target.record.id}`);
    if(request===lotteryDetailRequest&&target===lotteryTarget.value&&target.session===selected.value&&target.version===selectionGeneration)target.record=record;
  }catch(e){if(request===lotteryDetailRequest)lotteryError.value=e.message;}finally{if(request===lotteryDetailRequest)lotteryLoading.value=false;}
}
async function saveLotteryRemark(input){
  const target=lotteryTarget.value;if(!target||modalBusy.value||lotteryLoading.value)return;
  if(target.session!==selected.value||target.version!==selectionGeneration){lotteryError.value=ui.workbench.素材已切换请重新打开这条天选记录;return;}
  modalBusy.value=true;lotteryError.value='';
  try{const record=await api(`sessions/${target.session}/lotteries/${target.record.id}/note`,input);
    if(target===lotteryTarget.value&&target.session===selected.value&&target.version===selectionGeneration){target.record=record;lotteryEditing.value=false;invalidateMessages();await loadMessages(true);}
  }catch(e){lotteryError.value=e.message;}finally{modalBusy.value=false;}
}
const searchOpen=ref(false),searchButton=ref(null),customTarget=ref(null),customAction=ref(null);
const activeAction=computed(()=>{
  const action=customAction.value;
  return action?.seq===noticeSequence.value&&action.session===selected.value&&action.version===selectionGeneration?action:null;
});
watch(selected,()=>{searchOpen.value=false;query.value='';customAction.value=null;if(modal.value==='custom-message')closeModal();});
function toggleSearch(){
  if(searchOpen.value||query.value){collapseSearch();return;}
  searchOpen.value=true;
  void nextTick(()=>document.getElementById('message-search')?.focus());
}
function collapseSearch(){
  if(query.value)clearMessageSearch();
  searchOpen.value=false;
  void nextTick(()=>searchButton.value?.focus());
}
function openCustom(message=null){
  if(!canPreview.value||saving.value||scrubbing.value||modal.value)return;
  closeContext();
  if(isPlaying.value&&!loading.value)updateTime();
  pausePreview();
  customTarget.value={
    session:selected.value,version:selectionGeneration,at:Math.max(0,Math.min(Math.round(position.value),Math.ceil(duration.value)-1)),
    id:message?.id||'custom-'+crypto.randomUUID(),message,nickname:state.value.customNickname,
    highlighted:!!message&&highlighted.value.has(message.id)
  };
  modal.value='custom-message';
}
async function changeCustom(target,message,highlight,action){
  if(!target||modalBusy.value||saving.value)return;
  const current=()=>selected.value===target.session&&selectionGeneration===target.version;
  if(!current()){tell(ui.workbench.素材已切换请重新打开要编辑的弹幕);closeModal();return;}
  const id=target.id,rows=edit.value.customMessages||[],old=rows.find(row=>row.id===id);
  if(action!=='add'&&action!=='restore'&&!old){tell('这条弹幕已经删除。');return;}
  const marked=new Set(edit.value.highlighted||[]),wasMarked=marked.has(id),wasExcluded=excluded.value.has(id);
  if(message&&highlight)marked.add(id);else marked.delete(id);
  const customMessages=rows.filter(row=>row.id!==id);
  if(message)customMessages.push(message);
  const updated={...edit.value,customMessages,highlighted:[...marked]};
  if(action==='restore'&&target.excluded)updated.excluded=[...updated.excluded,id];
  modalBusy.value=true;
  try{
    const fromForm=action==='add'||action==='edit';
    if(!fromForm)edit.value=updated;
    if(!await (fromForm?editor.saveForm(updated):save())){
      if(editConflict.value&&current()){modalBusy.value=false;closeModal();}
      return;
    }
    if(!current())return;
    modalBusy.value=false;
    closeModal();
    if(action==='add'){
      state.value.customNickname=message.user;
      if(query.value||showGiftList.value||senderFilter.value){
        query.value='';searchOpen.value=false;showGiftList.value=false;senderFilter.value=null;searchChanged();
      }
    }
    if(message&&action!=='restore'&&message.time!==target.at)void playFrom(message.time,false);
    invalidateMessages();
    await Promise.all([loadMessages(true),loadOverlay()]);
    if(!current())return;
    const label={add:'已添加弹幕',edit:'已更新弹幕',delete:'已删除自定义弹幕',undo:'已撤销添加',restore:'已恢复自定义弹幕'}[action];
    tell(message?label+' · '+format(message.time):label,'success');
    customAction.value=['add','delete','edit'].includes(action)?{
      seq:noticeSequence.value,id,session:target.session,version:target.version,action,
      time:message?.time,old,wasMarked,excluded:wasExcluded
    }:null;
  }catch(error){tell(error.message);}finally{modalBusy.value=false;}
}
function saveCustom(message,highlight){
  const target=customTarget.value;
  return changeCustom(target,message,highlight,target?.message?'edit':'add');
}
function deleteCustom(message){
  closeContext();
  return changeCustom({id:message.id,session:selected.value,version:selectionGeneration},null,false,'delete');
}
function undoCustom(){
  const action=activeAction.value;
  if(action)void changeCustom(action,action.old,action.wasMarked,action.old?'restore':'undo');
}
function previewCustom(){
  const action=activeAction.value;
  if(!action)return;
  showOverlay.value=true;
  void playFrom(Math.max(0,action.time-2),true);
}
function openMessageEditor(message){
  if(saving.value||!selectionReady.value||message.type!=='d')return;
  closeContext();messageEditTarget.value={session:selected.value,version:selectionGeneration,message:applyMessageEdit(message,edit.value.messageEdits)};modal.value='edit-message';
}
async function saveMessageText(patch){
  const target=messageEditTarget.value;
  if(!target||saving.value||modalBusy.value)return;
  if(selected.value!==target.session||selectionGeneration!==target.version){tell(ui.workbench.素材已切换请重新打开要编辑的弹幕);closeModal();return;}
  modalBusy.value=true;
  try{
    const patches={...(edit.value.messageEdits||{})};if(patch===null)delete patches[target.message.id];else patches[target.message.id]=patch;
    if(await editor.saveForm({...edit.value,messageEdits:patches})){
      invalidateMessages();await Promise.all([loadMessages(true),loadOverlay()]);
      if(selected.value===target.session&&selectionGeneration===target.version){modalBusy.value=false;closeModal();tell(patch===null?ui.workbench.已恢复这条弹幕的原文:ui.workbench.已保存这条弹幕的昵称和内容,'success');}
    }else if(editConflict.value&&selected.value===target.session&&selectionGeneration===target.version){
      modalBusy.value=false;closeModal();
    }
  }catch(e){tell(e.message);}finally{modalBusy.value=false;}
}
function messageMenuKey(event){const buttons=[...event.currentTarget.querySelectorAll('button:not(:disabled)')],index=buttons.indexOf(document.activeElement);buttons[(index+(event.key==='ArrowUp'?-1:1)+buttons.length)%buttons.length]?.focus();}
async function showContext(event,session){closeContext();const rect=event.currentTarget.getBoundingClientRect();sessionMenu.value={session,x:Math.max(8,Math.min(event.clientX||rect.left+30,window.innerWidth-248)),y:Math.max(8,event.clientY||rect.bottom)};await nextTick();const menu=document.querySelector('.session-context');if(menu&&sessionMenu.value)sessionMenu.value.y=Math.max(8,Math.min(sessionMenu.value.y,window.innerHeight-menu.offsetHeight-8));menu?.querySelector('button:not(:disabled)')?.focus();}
const cancellingJobIds=ref([]);
const retryExportIds=ref([]);
async function abandonExport(job){
  closeContext();
  jobDeleteTarget.value={...job};
  jobDeletePreview.value=null;
  jobDeleteError.value='';
  jobDeleteRecordOnly.value=true;
  abandonSave.value=true;
  modal.value='delete-job';
  await nextTick();
  document.querySelector('.job-delete-cancel')?.focus();
}
async function retryExportJob(job){
  if(!job?.canRetryExport||retryExportIds.value.includes(job.id))return;
  closeContext();retryExportIds.value.push(job.id);
  try{
    const result=await api(`jobs/${encodeURIComponent(job.id)}/retry`,{});
    tell(result.status==='save_failed'?ui.workbench.成片已暂存重试保存无需重新编码:result.status==='done'?ui.workbench.导出完成:result.checkpointMissing?ui.workbench.导出断点缺失:ui.workbench.导出重试已安排,'success');
    await refresh();
  }
  catch(error){tell(error.message);}finally{retryExportIds.value=retryExportIds.value.filter(id=>id!==job.id);}
}
function jobCancellationBlock(job){return !job?ui.workbench.任务不存在:cancellingJobIds.value.includes(job.id)||job.status==='cancelling'?ui.workbench.正在取消请稍候:job.status==='saving'?ui.workbench.成片正在保存完成后可删除:!['queued','running','finalizing'].includes(job.status)?ui.workbench.该任务当前无法取消:'';}
async function cancelJob(job){
  const reason=jobCancellationBlock(job);if(reason){tell(reason);return;}
  closeContext();cancellingJobIds.value=[...cancellingJobIds.value,job.id];
  try{await api('jobs/'+encodeURIComponent(job.id)+'/cancel',{});tell(ui.workbench.导出已取消原始素材和已完成缓存保留,'success');await refresh();}
  catch(error){tell(error.message);}finally{cancellingJobIds.value=cancellingJobIds.value.filter(id=>id!==job.id);}
}
function jobRemovalBlock(job){return !job?ui.workbench.该导出任务已不存在:job.status==='save_failed'?ui.workbench.未保存成片禁止删除:['queued','running','finalizing','saving','cancelling'].includes(job.status)||retrySavingIds.value.includes(job.id)?ui.workbench.导出进行中禁止删除:!['done','failed','cancelled','canceled'].includes(job.status)?ui.workbench.该任务暂时无法删除:'';}
function jobStatusText(job){return ({queued:ui.workbench.等待导出,running:ui.workbench.正在导出,finalizing:ui.workbench.正在整理成片,saving:ui.workbench.正在保存,cancelling:ui.workbench.正在取消,interrupted:ui.workbench.待恢复,save_failed:ui.workbench.保存失败编码已完成,done:ui.workbench.导出完成,failed:ui.workbench.导出失败,cancelled:ui.workbench.已取消,canceled:ui.workbench.已取消})[job.status]||job.status;}
function jobDescription(job){return (job.scope==='full'?ui.workbench.完整素材:job.clipCount>1?ui.workbench.选段序号(job.clipIndex, job.clipCount):ui.workbench.选段)+' · '+(({clean:ui.workbench.纯净版,danmaku:ui.workbench.弹幕版,dual:ui.workbench.纯净弹幕双文件})[job.mode]||ui.workbench.视频)+' · '+date(job.created);}
function focusJob(id){bottomTab.value='jobs';void nextTick(()=>{const row=Array.from(document.querySelectorAll('.job-row')).find(element=>element.dataset.jobId===String(id));(row||document.querySelector('.jobs-panel'))?.focus({preventScroll:true});});}
function retrySaveReason(job){return !job?ui.workbench.该导出任务已不存在:retrySavingIds.value.includes(job.id)||job.status==='saving'?ui.workbench.正在提交或保存请稍候:job.status!=='save_failed'?ui.workbench.该任务当前不需要重试保存:job.canRetrySave!==true?ui.workbench.暂存成片暂不可用无法重试保存:'';}
async function openRetrySave(job){
  const blocked=retrySaveReason(job);if(blocked){tell(blocked);return;}closeContext();retrySaveTarget.value={id:job.id,scope:job.scope,description:jobDescription(job)};retrySaveDirectory.value=job.exportDirectory||'';retrySaveError.value='';modal.value='retry-save';await nextTick();document.querySelector('.retry-save-directory')?.focus();
}
async function browseRetryFolder(){
  if(modalBusy.value)return;const id=retrySaveTarget.value?.id;modalBusy.value=true;
  try{const value=await pickExportFolder(retrySaveDirectory.value);if(value&&modal.value==='retry-save'&&retrySaveTarget.value?.id===id)retrySaveDirectory.value=value;}
  catch(e){retrySaveError.value=e.message;}finally{modalBusy.value=false;}
}
async function retryJobSave(job,changeDirectory=false){
  const id=job?.id,current=state.value.jobs.find(item=>item.id===id),blocked=retrySaveReason(current);if(blocked){if(changeDirectory)retrySaveError.value=blocked;else tell(blocked);return;}
  if(changeDirectory&&(modal.value!=='retry-save'||retrySaveTarget.value?.id!==id||modalBusy.value))return;
  const directory=retrySaveDirectory.value.trim();if(changeDirectory&&!directory){retrySaveError.value=ui.workbench.请填写完整的保存文件夹路径;return;}
  retrySavingIds.value.push(id);delete jobRetryErrors.value[id];if(changeDirectory){modalBusy.value=true;retrySaveError.value='';}
  try{
    await api(`jobs/${encodeURIComponent(id)}/retry-save`,changeDirectory?{exportDirectory:directory}:{});
    if(disposing)return;
    const latest=state.value.jobs.find(item=>item.id===id);if(latest?.status==='save_failed'){latest.status='saving';latest.canRetrySave=false;latest.error='';}
    if(changeDirectory&&modal.value==='retry-save'&&retrySaveTarget.value?.id===id){modal.value='';retrySaveTarget.value=null;void nextTick(()=>focusJob(id));}
    tell(ui.workbench.已开始重试保存复用已编码的成片,'success');await refresh();
  }catch(e){if(disposing)return;jobRetryErrors.value[id]=e.message;if(changeDirectory&&modal.value==='retry-save'&&retrySaveTarget.value?.id===id)retrySaveError.value=e.message;else tell(e.message);await refresh();}
  finally{retrySavingIds.value=retrySavingIds.value.filter(value=>value!==id);if(changeDirectory)modalBusy.value=false;}
}
async function showJobContext(event,job){
  if(modal.value||modalBusy.value)return;closeContext();const rect=event.currentTarget.getBoundingClientRect(),keyboard=event.type==='keydown';
  jobMenu.value={id:job.id,x:Math.max(8,keyboard?rect.left+24:event.clientX),y:Math.max(8,keyboard?rect.bottom:event.clientY)};
  await nextTick();if(jobMenu.value?.id!==job.id)return;const menu=document.querySelector('.job-context');if(!menu)return;
  const bounds=menu.getBoundingClientRect();jobMenu.value.x=Math.max(8,Math.min(jobMenu.value.x,window.innerWidth-bounds.width-8));jobMenu.value.y=Math.max(8,Math.min(jobMenu.value.y,window.innerHeight-bounds.height-8));
  (menu.querySelector('button:not(:disabled)')||menu).focus({preventScroll:true});
}
async function loadJobDeletePreview(clearError=true){
  if(modal.value!=='delete-job'||!jobDeleteTarget.value)return;
  const id=jobDeleteTarget.value.id,request=++jobPreviewRequest;jobPreviewLoading.value=true;if(clearError)jobDeleteError.value='';
  try{const result=await api(`jobs/${encodeURIComponent(id)}/delete-preview`);if(request!==jobPreviewRequest||modal.value!=='delete-job'||jobDeleteTarget.value?.id!==id||disposing)return;if(result.id!==id||!Array.isArray(result.files)||(!result.blocked&&(typeof result.token!=='string'||!result.token.trim())))throw new Error(ui.workbench.无法核对该任务对应的导出文件请重试);jobDeletePreview.value=result;}
  catch(e){if(request===jobPreviewRequest&&modal.value==='delete-job'&&jobDeleteTarget.value?.id===id){jobDeletePreview.value=null;if(clearError||!jobDeleteError.value)jobDeleteError.value=e.message;}}
  finally{if(request===jobPreviewRequest)jobPreviewLoading.value=false;}
}
async function requestJobDelete(job){
  const blocked=jobRemovalBlock(job);if(blocked){tell(blocked);return;}closeContext();jobDeleteTarget.value={...job};jobDeletePreview.value=null;jobDeleteError.value='';jobDeleteRecordOnly.value=false;abandonSave.value=false;modal.value='delete-job';
  await nextTick();document.querySelector('.job-delete-cancel')?.focus();void loadJobDeletePreview();
}
async function confirmJobRemoval(){
  if(modal.value!=='delete-job'||modalBusy.value||jobDeleteBlock.value)return;
  const recordOnly=jobDeleteRecordOnly.value;
  if(!recordOnly&&(jobDeletePreview.value?.id!==jobDeleteTarget.value?.id||typeof jobDeletePreview.value?.token!=='string'||!jobDeletePreview.value.token.trim()))return;
  const id=jobDeleteTarget.value.id,token=jobDeletePreview.value?.token;modalBusy.value=true;jobDeleteError.value='';
  try{await api(`jobs/${encodeURIComponent(id)}/delete`,recordOnly?{confirmed:true,recordOnly:true,abandonSave:abandonSave.value}:{confirmed:true,token});state.value.jobs=state.value.jobs.filter(job=>job.id!==id);jobHistory.value=jobHistory.value.filter(job=>job.id!==id);modal.value='';jobPreviewRequest++;jobDeleteTarget.value=null;jobDeletePreview.value=null;tell(recordOnly?ui.workbench.任务记录已移除现有文件保留:ui.workbench.导出任务删除成功,'success');await refresh();await nextTick();focusJob(id);}
  catch(e){jobDeleteError.value=e.message;if(!recordOnly)await loadJobDeletePreview(false);}
  finally{modalBusy.value=false;}
}
function requestDelete(session){
  closeContext();
  if(cleanupAfterPublication.value.has(session.id)){void openCleanup();return;}
  materialDeleteError.value='';
  confirmTarget.value={id:session.id,title:session.title,created:session.created,duration:session.duration};modal.value='delete-session';
}
async function deleteRecording(id){
  // Only wait for acceptance; a disconnected page never cancels confirmed cleanup.
  return api('sessions/'+id+'/delete',{confirmed:true,background:true},{signal:AbortSignal.timeout(15000)});
}
const cleanupRequests=ref(new Set());
const finishCleanupId=ref('');
const cleanupBatchSize=ref(0);
const stoppingDeferred=ref('');
const reviewingRetained=ref(false);
async function reviewRetainedFiles() {
  if (reviewingRetained.value) return;
  reviewingRetained.value=true;
  try {
    await api('storage/cleanup/review?usage=if-retained',{});
    await refresh();
  } catch (error) {
    tell(error.message);
  } finally {
    reviewingRetained.value=false;
  }
}
async function stopDeferredCleanup(session) {
  if (stoppingDeferred.value || !state.value.deferredCleanup?.groups.some(group => group.session === session)) return;
  stoppingDeferred.value=session;
  try {
    const {stopped}=await api('sessions/'+encodeURIComponent(session)+'/stop-deferred-cleanup',{confirmed:true});
    tell(stopped ? ui.workbench.已停止补清(stopped) : ui.workbench.这场已无待补清文件,'success');
  } catch (error) {
    tell(error.message);
  } finally {
    await refresh();
    stoppingDeferred.value='';
  }
}
async function cleanVisibleMaterials(event){
  if(event.detail>1||cleanupBatchSize.value||cleanupRequests.value.size||!batchCandidates.value.length)return;
  const batch=batchCandidates.value;
  const ids=batch.map(item=>item.id);
  cleanupBatchSize.value=ids.length;
  finishCleanupId.value='';
  const tracked=batch.filter(item=>requestedDeletions.delete(item.id));
  try{
    const result=await api('sessions/cleanup-batch',{ids,confirmed:true});
    const finished=new Set(result.results.filter(item=>!item.pending).map(item=>item.id));
    state.value.pendingCleanup=(state.value.pendingCleanup||[]).filter(item=>!finished.has(item.id));
    tell(ui.workbench.批量清理结果(result,formatBytes(result.freedBytes)),result.failed?'error':'success');
  }catch(error){
    const pending=new Set(pendingCleanup.value.map(item=>item.id));
    for(const {id,title} of tracked)if(pending.has(id))requestedDeletions.set(id,{title});
    tell(error.message);
  }finally{
    cleanupBatchSize.value=0;
    void refresh();
  }
}
const finishCleanupItem=computed(()=>batchCandidates.value.find(item=>item.id===finishCleanupId.value && item.canFinishWithoutFiles===true && !item.task));
watch([modal,finishCleanupItem],([view,item])=>{if(view!=='settings'||!item)finishCleanupId.value='';});
function requestFinishCleanup(id){
  finishCleanupId.value=id;
  void nextTick(()=>document.getElementById('cancel-finish-cleanup-'+id)?.focus());
}
function cancelFinishCleanup(){
  const id=finishCleanupId.value;
  if(cleanupRequests.value.has(id))return;
  finishCleanupId.value='';
  void nextTick(()=>document.getElementById('finish-cleanup-'+id)?.focus());
}
async function confirmFinishCleanup(){
  const item=finishCleanupItem.value;
  if(!item||modal.value!=='settings'||cleanupRequests.value.has(item.id))return;
  cleanupRequests.value.add(item.id);
  // A completion snapshot can arrive before the POST returns. This action owns its notice.
  const wasTracked=requestedDeletions.delete(item.id);
  try{
    await api('sessions/'+encodeURIComponent(item.id)+'/finish-cleanup',{confirmed:true});
    state.value.pendingCleanup=(state.value.pendingCleanup||[]).filter(pending=>pending.id!==item.id);
    finishCleanupId.value='';
    tell(ui.workbench.已结束单条清理任务(item.title),'success');
  }catch(error){
    if(wasTracked && pendingCleanup.value.some(pending=>pending.id===item.id))requestedDeletions.set(item.id,{title:item.title});
    tell(error.message);
  }finally{
    cleanupRequests.value.delete(item.id);
    void refresh();
  }
}
async function retryCleanup(item,keepRetained=false){
  if(cleanupRequests.value.has(item.id))return;
  cleanupRequests.value.add(item.id);
  try{
    await api('sessions/'+item.id+'/retry-cleanup',{keepRetained});
    requestedDeletions.set(item.id,{title:item.title});
    await refresh();
  }catch(error){tell(error.message);}
  finally{cleanupRequests.value.delete(item.id);}
}
async function changePublicationCleanup(id,abandon=false){
  const current=pendingCleanup.value.find(item=>item.id===id && item.waitingForPublication);
  if(!current || (abandon && !current.publicationNeedsAttention) || cleanupRequests.value.has(id))return;
  cleanupRequests.value.add(id);
  try{
    const options={signal:AbortSignal.timeout(15000)};
    if(abandon){
      const result=await api('sessions/'+encodeURIComponent(id)+'/retry-cleanup',{abandonPublication:true,confirmed:true},options);
      tell(result.waitingForPublication?ui.workbench.已安排投稿后清理:ui.workbench.已开始后台清理可继续操作其他素材,'success');
    }else{
      const result=await api('sessions/'+encodeURIComponent(id)+'/cancel-publication-cleanup',{confirmed:true},options);
      tell(result.cancelled?ui.workbench.已撤回自动清理:ui.workbench.自动清理状态已变化,'success');
    }
  }catch(error){tell(error.name==='TimeoutError'?ui.workbench.清理操作响应超时:error.message);}
  finally{await refresh();cleanupRequests.value.delete(id);}
}
async function requestRemove(room){
  if(!roomAvailable(room,state.value.recorder)||roomBusyIds.value.includes(room.key))return;
  anchorModalReturnFocus=anchorMenu.value?.trigger;
  closeContext();
  confirmTarget.value={...room};
  modal.value='remove-room';
  await nextTick();
  document.querySelector('.modal .confirm-actions button')?.focus({preventScroll:true});
}
async function confirmRemoval(){if(!['remove-room','delete-session'].includes(modal.value)||!confirmTarget.value||modalBusy.value||deleteBlock.value)return;modalBusy.value=true;const kind=modal.value,target=confirmTarget.value;try{
  if(kind==='remove-room'){await api('anchors/'+target.key+'/remove',{confirmed:true});tell(ui.workbench.已移除监控主播已录制素材保留,'success');}
  else if(kind==='delete-session'){
    materialDeleteError.value='';
    const result=await deleteRecording(target.id);
    if(result.waitingForPublication)tell(ui.workbench.已安排投稿后清理,'success');
    else {
      requestedDeletions.set(target.id,{title:target.title});
      pages.forget(target.id);editor.forget(target.id);if(selected.value===target.id)resetSelection();
      tell(ui.workbench.已开始后台清理可继续操作其他素材,'success');
    }
  }
  modal.value='';if(kind==='remove-room')anchorModalReturnFocus=null;void refresh();
}catch(e){if(kind==='delete-session'){materialDeleteError.value=e.name==='TimeoutError'?ui.workbench.清理确认超时:e.message;tell(materialDeleteError.value);void refresh();}else tell(e.message);}finally{modalBusy.value=false;}}
function statusText(s){return ({recording:ui.common.录制中,waiting:ui.common.等待重连,finishing:ui.workbench.整理中,finished:ui.workbench.已完成,importing:ui.workbench.整理中})[s]||s;}
function tell(text,kind='error'){noticeSequence.value++;notice.value=text;noticeKind.value=kind;clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>notice.value='',8000);}
const stateTransport=stateSync({read:signal=>api('state?view=summary',undefined,{signal}),apply:applyState,connected:value=>{
  const reconnected=value&&!connected.value;
  connected.value=value;
  if(reconnected&&unsavedEdit.value&&!editConflict.value&&selectionReady.value&&!saving.value)void retryEditSave();
},detail:()=>refreshDetail()});
async function refreshDetail(force=false){
  if(disposing||detailBusy||!selected.value||(!force&&document.hidden))return;
  const id=selected.value,version=selectionGeneration,current=activeSession.value,initial=!selectionReady.value;
  const settled=detail.value?.id===id&&current?.status==='finished'&&detail.value.status==='finished'&&detail.value.duration===current.duration&&detail.value.sources.every(s=>s.metadata||!s.duration);
  if(!force&&settled&&Date.now()-detailRefreshedAt<30000)return;
  detailBusy=true;
  try{
    const result=await api(`sessions/${id}`,undefined,{signal:AbortSignal.timeout(8000)});
    if(disposing||selected.value!==id||version!==selectionGeneration)return;
    detail.value=result;detailRefreshedAt=Date.now();detailError.value='';
    const updatedEdit=editor.accept(id,result.edit,initial);
    if(initial){
      void loadJobHistory();
      if(!canUseRecordingTime.value)positionMode.value='video';
      query.value='';resetMessageKey();
      await Promise.all([loadMessages(true),loadOverlay()]);
    }else if(updatedEdit)refreshEditMedia();
    if(previewEnded.value&&isPlaying.value)playNext();
  }catch(error){
    if(selected.value!==id||version!==selectionGeneration)return;
    if(error.status===404){
      pages.forget(id);editor.forget(id);
      resetSelection();tell(error.message);
    }else if(initial)detailError.value=error.message;
  }finally{
    detailBusy=false;
    if(selected.value&&selectionGeneration!==version&&!selectionReady.value)void refreshDetail(true);
  }
}
function refreshEditMedia(){
  invalidateMessages();void loadMessages(true);void loadOverlay();void loadSignals(true);
}
async function retryEditSave(){
  if(await save())refreshEditMedia();
}
async function resolveConflict(useDraft){
  if(await editor.resolveConflict(useDraft))refreshEditMedia();
}
async function refresh(){await stateTransport.refresh();await refreshDetail(true);}
const syncingRecordingPolicy=ref(false);
const recordingPolicyFeedback=ref(null);
async function syncRecordingPolicy(){
  syncingRecordingPolicy.value=true;
  recordingPolicyFeedback.value=null;
  try{
    const result=await api('recording-policy/check',{});
    recordingPolicyFeedback.value={text:result.error||ui.workbench.已同步录制规则,error:!!result.error};
  }catch(error){recordingPolicyFeedback.value={text:error.message,error:true};}
  finally{syncingRecordingPolicy.value=false;}
}
async function choose(id){
  if(selected.value===id){closeContext();resetSelection();return;}
  selectionGeneration++;senderFilter.value=null;detailError.value='';resetJobHistory();
  detail.value=null;invalidateMessages();invalidateSignals(true);resetTimelineNavigation();
  disposePreview();overlayWindow=null;closeContext();clearDraftMarks();invalidatePreview();video.value?.pause();previewUrl.value='';isPlaying.value=false;loading.value=false;selected.value=id;detail.value=null;edit.value={revision:0,ranges:[],excluded:[],undo:[]};messages.value=[];giftRows.value=[];lotteryRows.value=[];giftFeed.value=[];overlayFeed.value=[];position.value=0;previewEnded.value=false;
  await refreshDetail(true);
}
function leaveRoomForm(event){
  if(!event.currentTarget.contains(event.relatedTarget)&&!roomUrl.value.trim()&&!addingRoom.value)roomExpanded.value=false;
}
function collapseRoomForm(event){
  if(event.isComposing||addingRoom.value)return;
  event.target.blur();
  roomExpanded.value=false;
}
async function roomAdded(result,entered){
  if(roomUrl.value.trim()===entered){
    roomUrl.value='';
    roomExpanded.value=false;
  }
  tell(ui.workbench.主播已添加已开启自动监控,'success');
  await refresh();
  if(!disposing&&result.platform==='xiaohongshu'&&result.needsCookie)modal.value='xiaohongshu-cookie-notice';
}
async function addRoom(){
  if(addingRoom.value||modal.value||!state.value.recorder.online||!roomUrl.value.trim())return;const entered=roomUrl.value.trim();addingRoom.value=true;
  try{
    const result=await api('anchors',{url:entered});if(disposing)return;
    if(result.needsSelection){roomChoice.value={...result,entered};roomChoicePlatform.value='';roomChoiceError.value='';modal.value='choose-room';await nextTick();document.querySelector('.room-choice-options input')?.focus();return;}
    await roomAdded(result,entered);
  }catch(e){if(!disposing)tell(e.message);}finally{addingRoom.value=false;}
}
async function confirmRoomChoice(){
  const candidate=roomChoice.value?.candidates.find(room=>room.platform===roomChoicePlatform.value);if(modalBusy.value||!candidate)return;
  const entered=roomChoice.value.entered;modalBusy.value=true;roomChoiceError.value='';
  try{
    const result=await api('anchors',{url:candidate.url});if(disposing)return;
    modal.value='';roomChoice.value=null;roomChoicePlatform.value='';
    await roomAdded(result,entered);
  }catch(e){if(!disposing)roomChoiceError.value=e.message;}finally{modalBusy.value=false;}
}
async function roomAction(anchor,action,data={}){if(roomBusyIds.value.includes(anchor.key))return;roomBusyIds.value.push(anchor.key);try{await api(`anchors/${anchor.key}/${action}`,data);await refresh();}catch(e){tell(e.message);}finally{roomBusyIds.value=roomBusyIds.value.filter(id=>id!==anchor.key);}}
async function addRange(){if(saving.value||!canPreview.value||draftDuration.value===null)return;const id=selected.value,version=selectionGeneration;try{const start=readMark('start'),end=readMark('end');if(start<0||end<=start||end>duration.value+.05)throw new Error(ui.workbench.请选择已录制范围内的起点和终点);edit.value.ranges.push({start,end:Math.min(end,duration.value),selected:true});if(await save()&&selected.value===id&&version===selectionGeneration)clearDraftMarks();}catch(e){tell(e.message);}}
async function selectRange(index,value){edit.value.ranges[index].selected=value;await save();}
async function selectAllRanges(value){for(const range of edit.value.ranges)range.selected=value;await save();}
async function removeRange(index){edit.value.ranges.splice(index,1);await save();}
async function moveRange(index,direction){const list=edit.value.ranges,[item]=list.splice(index,1);list.splice(index+direction,0,item);await save();}
const showingExcluded=ref(false),excludedToggle=ref(null);
watch([selected,danmakuVisible],()=>{showingExcluded.value=false;});
watch(()=>edit.value.excluded.length,count=>{
  if(!count && showingExcluded.value){
    showingExcluded.value=false;
    void nextTick(()=>document.getElementById('message-list-scroll')?.focus({preventScroll:true}));
  }
});
function closeExcluded(){
  showingExcluded.value=false;
  void nextTick(()=>excludedToggle.value?.focus({preventScroll:true}));
}
function restoreExcluded(id){
  if(excluded.value.has(id))void changeExclusion(id);
}
async function changeExclusion(messageId){
  const sessionId=selected.value,version=selectionGeneration;
  await editor.toggleExclusion(messageId);
  if(sessionId===selected.value&&version===selectionGeneration)void loadSignals(true);
}
function startMarkerScrub(which){
  activeMarker.value=which;
  startPlaybackScrub(false);
}
function moveMarkerScrub(which,time){
  dragMark(which,time);
  if(activeMarker.value===which)movePlaybackScrub(time);
}
function commitMarkerScrub(time){
  if(activeMarker.value)commitScrub(time,false);
  else previewMark(time);
}
function startPlaybackScrub(pan){
  if(!pan)startScrub();
  timelineDragging.value=true;
  timelineAutoFollow.value=false;
  cancelPendingFollow();
}
function movePlaybackScrub(time){
  moveScrub(time);
  if(shouldFollowPlayback())previewMessageNavigation(time);
}
function finishPlaybackScrub(cancelled){
  if(cancelled)cancelScrub();
  stopMessageDrag();
  endTimelineDrag();
  finishMessageScrub();
}
function sameMessages(a,b){return a.length===b.length&&a.every((m,i)=>m.id===b[i].id&&m.time===b[i].time&&m.text===b[i].text&&m.color===b[i].color&&m.user===b[i].user&&m.senderId===b[i].senderId&&m.senderPlatform===b[i].senderPlatform&&m.edited===b[i].edited&&m.originalUser===b[i].originalUser&&m.originalText===b[i].originalText);}
let giftFeedBusy=false, giftWindow=null;
async function loadGiftOverlay(){
  if(!giftPreviewEnabled.value||!selectionReady.value||giftFeedBusy)return;
  const id=selected.value,version=selectionGeneration,at=position.value;
  const style=JSON.stringify(state.value.giftStyle),live=activeSession.value?.status!=='finished';
  if(giftWindow?.id===id&&giftWindow.version===version&&giftWindow.style===style&&at>=giftWindow.from&&at<giftWindow.to&&
      Date.now()-giftWindow.loaded<(live?2000:45000))return;
  const from=Math.floor(at/30)*30,to=from+60;
  giftFeedBusy=true;
  try{
    const events=await api(`sessions/${id}/gifts?from=${from}&to=${to}&overlay=1`);
    if(version===selectionGeneration&&id===selected.value&&style===JSON.stringify(state.value.giftStyle)){
      giftFeed.value=events;
      giftWindow={id,version,style,from,to,loaded:Date.now()};
    }
  }catch{}finally{giftFeedBusy=false;}
}
async function loadOverlay(){
  if(document.hidden)return;
  void loadGiftOverlay();if(!showOverlay.value)return;
  if(!selectionReady.value||overlayBusy)return;const id=selected.value,t=position.value,version=selectionGeneration;
  if(containsOverlay(overlayWindow,id,t))return;
  const from=Math.max(0,t-45),to=t+35,recordedDuration=duration.value,finished=activeSession.value?.status==='finished',request=++overlayRequest;overlayBusy=true;
  try{const result=await api(`sessions/${id}/messages?from=${from}&to=${to}&overlay=1`);if(request===overlayRequest&&version===selectionGeneration&&id===selected.value){if(!sameMessages(overlayFeed.value,result))overlayFeed.value=result;overlayWindow=makeOverlayWindow(id,from,to,recordedDuration,finished,result);}}
  catch{}finally{if(request===overlayRequest)overlayBusy=false;}
}
let applyingUpdate=false;
watch(()=>[state.value.updates?.status,state.value.updates?.autoInstall,state.value.updates?.installBlocked],async()=>{
  const update=state.value.updates;
  if(!isDesktop||applyingUpdate||update?.status!=='ready'||!update.autoInstall||update.installBlocked)return;
  applyingUpdate=true;
  try{tell(ui.workbench.正在准备更新完成后自动重新打开);await applyUpdate();}
  catch(error){tell(error.message);if(!/已有任务|等待当前|有录制任务/.test(error.message))await api('updates/cancel',{}).catch(()=>{});}
  finally{applyingUpdate=false;}
});
async function applyDanmakuSettings(result){const rateChanged=state.value.danmakuPerSecond!==result.danmakuPerSecond;state.value={...state.value,highlightStyle:result.highlightStyle,danmakuStyle:result.danmakuStyle,danmakuPerSecond:result.danmakuPerSecond,danmakuFont:result.danmakuFont};if(rateChanged){invalidateMessages();invalidateSignals(true);await Promise.all([loadMessages(true),loadOverlay()]);}}
async function setCloseAction(value){if(closeActionBusy.value)return;closeActionBusy.value=true;closeActionDraft.value=value;closeActionError.value='';try{const result=await api('settings',{closeAction:value});state.value={...state.value,closeAction:result.closeAction};await refresh();}catch(e){closeActionError.value=e.message;}finally{closeActionDraft.value=null;closeActionBusy.value=false;}}
// Timeline sliders consume key events for seeking. Keep view shortcuts available after a drag.
function onViewKey(e){
  if(!selected.value||e.repeat||e.isComposing||e.metaKey||e.ctrlKey||e.altKey||scrubbing.value||timelineDragging.value||
    modal.value||sessionMenu.value||jobMenu.value||messageMenu.value||anchorMenu.value||showingExcluded.value||
    !e.target.closest?.('.editor')||e.target.closest('input,textarea,select,[contenteditable]'))return;
  if(e.code==='KeyF')toggleFull();
  else if(e.key==='Escape'&&previewMode.value!=='normal')exitView();
  else return;
  e.preventDefault();e.stopPropagation();
}
function onKey(e){
  const menuOpen=sessionMenu.value||jobMenu.value||messageMenu.value||anchorMenu.value;
  if(e.key==='Escape'){
    if(showingExcluded.value&&!modal.value&&!menuOpen){closeExcluded();return;}
    if(!menuOpen&&!modal.value&&previewMode.value!=='normal'){exitView();return;}
    if(anchorMenu.value){closeAnchorContextWithFocus();return;}
    const jobId=jobMenu.value?.id;
    closeContext();closeModal();
    if(jobId)focusJob(jobId);
    return;
  }
  if(menuOpen||modal.value||['INPUT','TEXTAREA','SELECT'].includes(e.target.tagName))return;
  if(e.metaKey||e.ctrlKey||e.altKey)return;
  wake();
  if(e.code==='KeyF'&&selected.value&&!e.repeat&&!scrubbing.value){e.preventDefault();toggleFull();return;}
  if(e.code==='Space'){e.preventDefault();void togglePlay();}
  else if(e.code==='ArrowLeft'){e.preventDefault();step(-1);}
  else if(e.code==='ArrowRight'){e.preventDefault();step(1);}
  else if(e.key.toLowerCase()==='i')setMark('start');
  else if(e.key.toLowerCase()==='o')setMark('end');
}
watch([selectionReady,selected],()=>{invalidateSignals(true);void loadSignals(true);});
watch(()=>[selected.value,previewUrl.value],()=>{recordingCameraEvents.value=[];});
watch(timelineWindow,()=>{signalsError.value='';queueWindowSignals(false);},{flush:'sync'});
watch(position,value=>{if(timelineAutoFollow.value&&!timelineDragging.value&&!scrubbing.value&&timelineWindow.value)setTimelineWindow(followWindow(duration.value,timelineWindow.value,value));});
onMounted(()=>{stateTransport.start();messageTimer=setInterval(()=>{void loadMessages(false);void loadOverlay();},1500);signalsTimer=setInterval(()=>void loadSignals(),3000);document.addEventListener('visibilitychange',signalsVisibility);window.addEventListener('keydown',onKey);window.addEventListener('pointerdown',closeContext);window.addEventListener('pointerup',previewVolumeUp);window.addEventListener('pointercancel',previewVolumeUp);window.addEventListener('blur',closeContext);window.addEventListener('blur',modalBackdropClick.reset);});
onMounted(()=>window.addEventListener('keydown',onViewKey,true));
onBeforeUnmount(()=>window.removeEventListener('keydown',onViewKey,true));
onMounted(()=>window.addEventListener('pagehide',releasePagePreview));
onBeforeUnmount(()=>window.removeEventListener('pagehide',releasePagePreview));
onBeforeUnmount(()=>{disposePreview();disposing=true;clearTimeout(windowSignalTimer);invalidateSignals();invalidateMessages();stateTransport.close();clearInterval(messageTimer);clearInterval(signalsTimer);closeMessageBrowser();clearTimeout(noticeTimer);document.removeEventListener('visibilitychange',signalsVisibility);window.removeEventListener('keydown',onKey);window.removeEventListener('pointerdown',closeContext);window.removeEventListener('pointerup',previewVolumeUp);window.removeEventListener('pointercancel',previewVolumeUp);window.removeEventListener('blur',closeContext);window.removeEventListener('blur',modalBackdropClick.reset);modalBackdropClick.reset();});
</script>

<template>
  <!-- REMOVE_AFTER_2027_01_10 -->
  <NewYearGreeting v-if="showGreeting" @close="showGreeting=false"/>
  <div class="app-shell" :data-preview="previewMode" :class="{'preview-idle':idle&&isPlaying&&!scrubbing&&!modal,'preview-resizing':resizing}" @pointermove.capture="wake" @pointerdown.capture="wake">
    <header class="topbar">
      <div class="brand">
        <img class="brand-icon" :src="appIcon" alt="" width="30" height="30"/>
        <strong>{{ ui.workbench.菜播录包机 }}</strong>
        <button
          v-if="powerStrategy"
          type="button"
          class="core-status power-strategy-status"
          :class="{ 'is-enabled': powerStrategy.enabled }"
          :title="ui.power.打开录制与休眠设置"
          aria-haspopup="dialog"
          @keydown.stop
          @click="openPowerStrategySettings"
        >
          <i aria-hidden="true"/>
          {{ powerStrategy.enabled ? ui.power.防休眠电源策略开启 : ui.power.防休眠电源策略关闭 }}
        </button>
      </div>
      <div v-if="workbenchTheme==='newYear2027'" class="ny-banner" aria-hidden="true"><span>2027</span></div>
      <div class="top-actions"><button v-if="selected" class="button subtle panel-toggle" :aria-label="ui.workbench.切换弹幕栏" @keydown.stop :aria-expanded="danmakuVisible" aria-controls="danmaku-panel" :title="ui.workbench.展开或收起弹幕列表" @click="danmakuPreference=!danmakuVisible"><MessageSquareText :size="16"/><span>{{ ui.workbench.弹幕 }}</span></button><WorkbenchThemePicker :theme="workbenchTheme" :saving="!!choosingTheme" @select="setWorkbenchTheme"/><RecorderStatus :recorder="state.recorder" :rooms="state.rooms" :anchors="state.anchors" :connected="connected" :label="coreStatus"/><button class="button subtle workbench-settings-trigger" :aria-label="ui.workbench.设置" @click="openSettings()"><Settings :size="16"/><span>{{ ui.workbench.设置 }}</span></button></div>
    </header>
    <div class="notification-stack">
    <DismissibleNotice
      v-if="powerStrategy?.needsActivation && !dismissedPowerActivation && !modal"
      class="update-reminder"
      :aria-label="ui.power.可以启动合盖保护"
      @keydown.space.stop
      @dismiss="dismissedPowerActivation = true"
    >
      <strong>{{ ui.power.可以启动合盖保护 }}</strong>
      <p>{{ ui.power.监控任务待确认保护 }}</p>
      <button type="button" class="button small" @click="openPowerStrategySettings">{{ ui.power.打开录制与休眠设置 }}</button>
    </DismissibleNotice>
    <DismissibleNotice v-if="state.updates?.candidate&&(state.updates.status==='downloading'||state.updates.autoInstall)" v-show="!modal" class="update-reminder" :aria-label="ui.workbench.更新进度" :close-label="ui.workbench.关闭更新进度" :key="state.updates.candidate.key"><div><strong>{{ state.updates.status==='downloading'?ui.workbench.正在下载更新:ui.workbench.更新已准备好 }}</strong><p>{{ state.updates.candidate.version }} · {{ state.updates.status==='downloading'?ui.workbench.下载完成并校验后再安装:state.updates.installBlocked||ui.workbench.将在空闲时更新并重新打开 }}</p></div><button class="button small" @click="openUpdateSettings">{{ ui.workbench.查看进度 }}</button></DismissibleNotice>
    <DismissibleNotice v-if="state.recovery?.safeMode||state.recovery?.recovering||state.recovery?.isolatedRecords||state.recovery?.coreConfigRecovered||state.recovery?.error" class="update-reminder" :aria-label="ui.workbench.数据恢复" :close-label="ui.workbench.关闭数据恢复提示" :key="recoveryNoticeKey" role="status"><div><strong>{{ state.recovery.safeMode?ui.workbench.已启用安全数据区:state.recovery.recovering?ui.workbench.正在恢复上次任务:ui.workbench.旧数据异常已隔离 }}</strong><p>{{ state.recovery.safeMode?ui.workbench.安全数据区说明:state.recovery.error|| (state.recovery.recovering?ui.workbench.界面已打开任务恢复完成后可继续操作:state.recovery.coreConfigRecovered?ui.workbench.配置恢复说明:ui.workbench.异常数据恢复说明) }}</p></div><button v-if="state.recovery.safeMode" class="button small" @click="openFolder({kind:'retained'})"><FolderOpen :size="16"/>{{ ui.workbench.查看旧录像 }}</button></DismissibleNotice>
    </div>
    <div class="workspace" :class="{'danmaku-collapsed':!danmakuVisible}">
      <div class="library-column">
      <aside id="library-panel" class="library">
        <button v-if="pendingCleanup.length" class="button subtle" @click="openCleanup">{{ ui.workbench.素材清理进度查看 }}</button>
        <section class="room-section" :aria-label="ui.workbench.监控主播"><h2><Radio :size="17"/>{{ ui.workbench.监控主播 }}<span v-if="state.anchors?.length" class="library-count">{{ state.anchors.length }}</span></h2>
          <form class="room-form" :class="{'is-open':roomExpanded}" :aria-busy="addingRoom"
            @focusin="roomExpanded=true" @focusout="leaveRoomForm" @keydown.esc.stop="collapseRoomForm" @submit.prevent="addRoom">
            <div class="room-link">
              <component :is="roomExpanded||roomUrl.trim()?Link2:Plus" :size="15" aria-hidden="true"/>
              <input v-model="roomUrl" :aria-label="ui.workbench.主播直播间或抖音名片分享内容"
                :placeholder="roomExpanded?ui.workbench.链接或房间号:ui.workbench.添加主播"
                autocomplete="off" :spellcheck="false" :disabled="addingRoom"/>
            </div>
            <button v-show="roomExpanded" class="button primary small" type="submit" :aria-label="ui.workbench.添加主播"
              :disabled="addingRoom||!state.recorder.online||!roomUrl.trim()">
              <LoaderCircle v-if="addingRoom" class="spin" :size="15"/>
              <span v-else>{{ ui.workbench.添加 }}</span>
            </button>
          </form>
          <p v-if="!state.recorder.online||!state.recorder.biliOnline&&state.recorder.error" class="room-offline" role="status">{{ state.recorder.error || ui.workbench.正在连接录制服务 }}</p>
          <p v-if="state.recorder.policy?.notice" class="room-offline" role="status">{{ state.recorder.policy.notice }}</p>
          <MonitoredAnchors
            :anchors="state.anchors||[]"
            :recorder="state.recorder"
            :busy="roomBusyIds"
            :menu-key="anchorMenu?.key"
            @action="roomAction"
            @menu="showAnchorContext"
          />
        </section>
        <section class="recording-section"><div class="section-heading"><h2><Film :size="17"/>{{ ui.workbench.录像素材 }}<span v-if="materialSessions.length" class="library-count">{{ materialSessions.length }}{{ state.sessions.length===200&&!noMoreSessions?'+':'' }}</span></h2></div>
          <div v-if="!state.sessions.length" class="rail-empty">{{ ui.workbench.暂无录像素材 }}</div>
          <div v-for="session in materialSessions" :key="session.id" class="session-item" :class="{selected:selected===session.id}" @contextmenu.prevent="showContext($event,session)" @keydown.shift.f10.prevent="showContext($event,session)" @keydown.context-menu.prevent="showContext($event,session)" ><button type="button" class="session-select" :aria-pressed="selected===session.id" @click="choose(session.id)" :title="selected===session.id?ui.workbench.再次点击取消选中右键管理素材:ui.workbench.点击选择素材右键管理素材"><PlatformBadge v-if="session.platform&&session.platform!=='unknown'" :platform="session.platform" compact/><Film v-else :size="20"/><span><strong :title="session.title||session.hostName">{{ session.title||session.hostName }}</strong><small v-if="session.captureKinds?.length||session.hostName" class="session-origin"><span v-for="kind in session.captureKinds?.length?session.captureKinds:['self']" :key="kind" class="session-origin-group" :title="materialPeople(session,kind)"><span class="session-origin-kind">{{ kind==='guest'?ui.workbench.连麦:ui.workbench.直播 }}</span><span v-if="materialPeople(session,kind)" class="session-origin-name">{{ materialPeople(session,kind) }}</span></span></small><small class="session-date">{{ date(session.created) }}</small>
              <span class="session-meta" :class="{'is-live':session.status==='recording'}">
                <i v-if="session.status==='recording'" class="live-dot online"/>
                {{ statusText(session.status) }}
                <time>{{ format(session.duration) }}</time>
              </span></span></button><button type="button" class="icon-button session-more" :aria-label="ui.workbench.素材操作" :title="ui.workbench.素材操作" aria-haspopup="menu" :aria-expanded="sessionMenu?.session.id===session.id" @keydown.stop @click.stop="showContext($event,session)"><MoreHorizontal :size="16"/></button></div>
          <button v-if="state.sessions.length===200&&!noMoreSessions" type="button" class="button small subtle" :disabled="loadingOlder" @click="loadOlderSessions">{{ ui.workbench.加载更早素材 }}</button>
        </section>
      </aside>
      <!-- REMOVE_AFTER_2027_01_10: remove v-on only. Keep this illustration as a static part of the theme. -->
      <img v-if="workbenchTheme==='newYear2027'" class="ny-mascot" :src="newYearBao" alt="" draggable="false" v-on="replayEvents"/>
      </div>
      <main class="editor" :class="{'editor-empty':!selected}">
        <div v-if="detailError" role="status" class="editor-heading"><span>{{ detailError }}</span><button type="button" class="button small" @click="refreshDetail(true)">{{ ui.workbench.重新加载素材 }}</button></div>
        <div class="editor-preview" @wheel.passive="scrollFromPlayer">
        <div v-if="selected" class="editor-heading">
          <div>
            <h1>{{ activeSession?.hostName||activeSession?.title }}</h1>
            <span v-if="activeSession?.status==='recording'" class="recording-label"><i class="live-dot online"/>{{ ui.common.录制中 }}</span>
            <span v-if="activeSession?.hostName && activeSession.title && activeSession.title!==activeSession.hostName" class="editor-title" :title="activeSession.title">{{ activeSession.title }}</span>
          </div>
          <div class="view-actions">
            <time v-if="activeSession?.created"><CalendarDays :size="14" aria-hidden="true"/>{{ date(activeSession.created) }}</time>
            <button v-if="enlarged&&edit.ranges.length" type="button" class="view-action jump-clips" aria-controls="editor-scroll" @click="jumpToClips">
              <template v-if="viewingClips&&bottomTab==='clips'"><ChevronUp :size="15"/>回到时间轴</template>
              <template v-else><ChevronDown :size="15"/>选段 {{ selectedRanges.length }}/{{ edit.ranges.length }}</template>
            </button>
            <button v-if="enlarged" class="view-action" type="button" :aria-expanded="danmakuVisible" aria-controls="danmaku-panel" aria-label="切换弹幕栏" title="切换弹幕栏" @click="danmakuPreference=!danmakuPreference"><MessageSquareText :size="16"/></button>
            <button class="view-action" type="button" :aria-pressed="enlarged" @click="enlarged=!enlarged"><Shrink v-if="enlarged" :size="15"/><Expand v-else :size="15"/>{{ enlarged?'还原预览':'放大预览' }}</button>
            <button class="view-action" type="button" aria-label="全屏剪辑" title="全屏剪辑 (F)" @click="toggleFull"><Maximize :size="16"/></button>
          </div>
        </div>
        <div v-if="activeSession?.error" class="inline-warning"><AlertCircle :size="16"/><span>{{ activeSession.error }}</span></div>
        <div v-if="selected" ref="stage" :style="stageSize" class="video-stage" :class="{'preview-selected':!!selected}">
          <video v-if="previewUrl" :key="previewUrl" ref="video" :src="previewUrl" playsinline preload="auto" @loadeddata="loaded" @canplay="loaded" @seeked="loaded" @timeupdate="updateTime" @play="played" @pause="paused" @waiting="waiting" @playing="loaded" @ended="ended" @error="failed" @click="togglePlay"/>
          <div v-if="!previewUrl&&!scrubFrame&&!scrubGap" class="preview-empty"><button v-if="selected" class="preview-start" :disabled="!canPreview" :aria-label="canPreview?ui.workbench.播放预览:ui.workbench.等待录制画面" @click="togglePlay"><Play v-if="canPreview" :size="42" aria-hidden="true"/><Video v-else :size="42" aria-hidden="true"/></button><strong v-if="!canPreview">{{ selected?ui.workbench.等待录制画面:ui.workbench.选择一段录像 }}</strong></div>
          <div v-if="loading" class="video-loading"><LoaderCircle :size="30" class="spin"/><span>{{ ui.workbench.正在读取画面 }}</span></div>
          <RecordingLayout v-if="previewUrl" :video="video" :events="recordingCameraEvents" :style="state.recordingStyle" :base="previewBase" :loading="loading"/>
          <DanmakuOverlay v-if="previewUrl" @font-error="tell(ui.workbench.字体未能加载请在设置中重新导入)" @visible-danmaku="visibleDanmaku=$event" :font="state.danmakuFont" :style="state.danmakuStyle" :video="video" :base="previewBase" :messages="overlayFeed" :highlighted="highlighted" :highlight-style="state.highlightStyle" :message-edits="edit.messageEdits" :excluded="excluded" :enabled="showOverlay" :loading="loading"/>
          <LinkmicOverlay v-if="previewUrl" @cameras="recordingCameraEvents=$event" :session="selected" :video="video" :base="previewBase" :loading="loading"/>
          <GiftOverlay v-if="giftPreviewEnabled&&previewUrl" :events="previewGiftEvents" :video="video" :base="previewBase"
            :style="state.giftStyle" :loading="loading" :camera-events="recordingCameraEvents" :recording-style="state.recordingStyle"
            :sources="detail?.sources" @visible="visibleGiftIds=$event"/>
          <RecordingTimestamp v-if="(previewUrl||scrubFrame)&&!scrubGap&&state.previewTimestamp===true&&selectionReady" :video="video" :picture="scrubFrame" :base="previewBase" :session="activeSession" :sources="detail?.sources" :loading="loading" :timestamp-style="state.previewTimestampStyle" :timestamp-position="state.previewTimestampPosition"/>
          <canvas ref="scrubCanvas" v-show="scrubFrame" class="preview-scrub-frame" aria-hidden="true"/>
          <div v-if="scrubGap" class="preview-scrub-gap" role="status">{{ ui.workbench.该位置暂时没有录制画面 }}</div>
        </div>
        <div v-if="selected" class="playback-toolbar">
          <div v-if="fullscreen" class="full-track">
            <div class="full-progress" :style="{width:position/Math.max(duration,.001)*100+'%'}"/>
            <i v-for="(point,index) in [draftStart,draftEnd]" :key="index" v-show="point!==null" :style="{left:point/Math.max(duration,.001)*100+'%'}"/>
            <TimelineScrubber :from="0" :to="duration" :duration="duration" :time="position" :disabled="!canPreview" @start="startPlaybackScrub" @change="movePlaybackScrub" @commit="commitScrub" @end="finishPlaybackScrub"/>
          </div>
          <div class="playback-left"><button class="icon-button" :aria-label="ui.workbench.上一帧" :title="ui.workbench.上一帧左方向键" :disabled="!canPreview" @click="step(-1)"><StepBack :size="21"/></button><button class="icon-button play" :disabled="!canPreview" :aria-label="isPlaying?ui.workbench.暂停:ui.workbench.播放" @click="togglePlay"><Pause v-if="isPlaying" :size="25"/><Play v-else :size="25"/></button><button class="icon-button" :aria-label="ui.workbench.下一帧" :title="ui.workbench.下一帧右方向键" :disabled="!canPreview" @click="step(1)"><StepForward :size="21"/></button><div class="preview-volume" :class="{open:previewVolumeOpen}" @pointerenter="openPreviewVolume" @pointerleave="leavePreviewVolume" @pointerdown="previewVolumeDown"><button type="button" class="icon-button" :disabled="!canPreview" :aria-pressed="previewMuted||previewVolume===0" :aria-label="previewMuted||previewVolume===0?ui.workbench.恢复预览声音:ui.workbench.静音预览" :title="(previewMuted||previewVolume===0?ui.workbench.预览已静音点击恢复声音:ui.workbench.点击静音预览)+ui.workbench.只改变这里的播放导出视频的声音不变" @click="togglePreviewMute"><VolumeX v-if="previewMuted||previewVolume===0" :size="18"/><Volume1 v-else-if="previewVolume<0.5" :size="18"/><Volume2 v-else :size="18"/></button><div class="preview-volume-pop"><div class="preview-volume-rotator"><input type="range" min="0" max="100" step="1" :value="Math.round(previewSlider*100)" :disabled="!canPreview" :aria-label="ui.workbench.预览音量" :title="ui.workbench.预览音量预览音量+Math.round(previewSlider*100)+'%'" @input="setPreviewVolume"/></div></div></div><span class="playback-time">{{ format(position) }} <span>/ {{ format(duration) }}</span></span></div><div v-if="fullscreen" class="full-tools">
            <button class="view-action" :disabled="!canPreview||saving||(marksComplete&&draftDuration===null)" @click="marksComplete?addRange():placeMarker()">
              <Scissors v-if="marksComplete" :size="16"/><Flag v-else :size="16"/>{{ marksComplete?'添加选段':startMarked||endMarked?'标记另一点':'标记点' }}
            </button>
            <button v-if="startMarked||endMarked" class="view-action" title="清除标记" aria-label="清除标记" @click="clearDraftMarks"><RotateCcw :size="16"/></button>
            <button class="view-action" :disabled="!canPreview||saving" aria-label="添加弹幕" title="添加弹幕" @click="openCustom()"><Send :size="16"/><span>添加弹幕</span></button>
            <button class="view-action" :aria-expanded="fullPanel" aria-controls="danmaku-panel" title="切换弹幕栏" aria-label="切换弹幕栏" @click="fullPanel=!fullPanel"><MessageSquareText :size="17"/></button>
            <button class="view-action" aria-label="退出全屏剪辑" title="退出全屏剪辑 (Esc)" @click="toggleFull"><Minimize :size="17"/></button>
          </div><div v-else class="playback-right"><button v-if="activeSession?.status==='recording'" class="button subtle" :disabled="!canPreview" @click="returnToLatest"><RotateCcw :size="16"/>{{ ui.workbench.回到最新 }}</button>
          <div class="preview-display-options" role="group" :aria-label="ui.workbench.画面显示">
            <label class="checkbox"><input v-model="showOverlay" type="checkbox"/>{{ ui.workbench.弹幕 }}</label>
            <label class="checkbox"><input type="checkbox" :checked="previewGifts" :disabled="savingPreviewGifts" @change="setPreviewGifts"/>{{ ui.gifts.礼物 }}</label>
            <label class="checkbox"><input type="checkbox" :checked="previewSC" :disabled="savingPreviewGifts" @change="setPreviewGifts($event,'scPreview')"/>醒目留言</label>
          </div>
        </div></div>
        </div>
        <div v-if="selected&&previewMode==='normal'" class="preview-divider" role="separator" aria-orientation="horizontal" tabindex="0"
          aria-label="调整预览高度" title="上下拖动调整预览高度，双击恢复默认" @dblclick="resetSize"
          @pointerdown.prevent="startResize" @pointermove="moveResize" @pointerup="endResize" @pointercancel="endResize($event,true)" @lostpointercapture="endResize"
          @keydown.up.prevent.stop="resizeBy(-20)" @keydown.down.prevent.stop="resizeBy(20)" @keydown.home.prevent.stop="resetSize"><i/></div>
        <section v-if="!selected && materialSessions.length" class="editor-empty-hint">
          <h1>{{ ui.workbench.选择一段录像 }}</h1>
          <button type="button" class="button" @click="choose(materialSessions[0].id)">
            <Play :size="15" aria-hidden="true"/>{{ ui.workbench.打开最近录像 }}
          </button>
        </section>
        <div v-if="selected" ref="editorScroll" id="editor-scroll" class="editor-scroll" @scroll.passive="updateClipView">
        <section class="timeline-section" :aria-label="ui.workbench.连续录像时间轴" :data-view-from="viewport.from" :data-view-to="viewport.to">
          <div v-if="coverage.gaps.length" class="recording-gap-notice" role="status" :title="ui.workbench.时间跨度+' '+format(duration)+' '+ui.workbench.可用片段+' '+format(coverage.available)+ui.workbench.空档定位说明"><AlertCircle :size="15"/><div><strong>{{ ui.workbench.有 }} {{ coverage.gaps.length }} {{ ui.workbench.处录制空档共 }} {{ format(coverage.missing) }}</strong></div></div>
          <div class="timeline-view-controls"><span class="timeline-window-label"><AudioLines :size="15" aria-hidden="true"/>{{ timelineWindow?(timelineAutoFollow?ui.workbench.跟随播放:ui.workbench.手动查看):ui.workbench.全场 }} · {{ format(viewSpan) }}</span><div class="timeline-zoom" role="group" :aria-label="ui.workbench.时间轴查看范围" @keydown.stop>
            <button class="timeline-zoom-icon" type="button" :aria-label="ui.workbench.缩小时间轴" :title="ui.workbench.缩小时间轴显示更长范围" :disabled="!canPreview||viewSpan>=duration-.001" @click="zoomTimeline(2)"><Minus :size="14"/></button>
            <button class="timeline-zoom-icon" type="button" :aria-label="ui.workbench.放大时间轴" :title="ui.workbench.放大时间轴最小查看10秒" :disabled="!canPreview||viewSpan<=Math.min(10,duration)+.001" @click="zoomTimeline(.5)"><Plus :size="14"/></button>
            <button type="button" :disabled="!canPreview" :aria-pressed="!!timelineWindow&&Math.abs(viewSpan-Math.min(120,duration))<.001" :title="ui.workbench.以当前播放位置为中心查看两分钟" @click="focusTimeline">{{ ui.workbench.选项2分钟 }}</button>
            <button type="button" :disabled="!canPreview" :aria-pressed="!timelineWindow" @click="setTimelineWindow(null)">{{ ui.workbench.全场 }}</button>
            <button type="button" :disabled="!canPreview||!timelineWindow" :title="ui.workbench.回到播放位置并恢复时间轴自动跟随" :aria-pressed="timelineAutoFollow" @click="returnToPosition"><Target :size="12"/>{{ ui.workbench.回到播放位置 }}</button>
          </div></div>
          <div class="ruler"><span v-for="n in 5" :key="n" :class="{'ruler-quarter':n===2||n===4}">{{ format(viewport.from+(viewport.to-viewport.from)*(n-1)/4) }}</span></div>
          <div id="timeline-tracks" class="timeline-tracks"><div class="timeline"><div class="timeline-track"/>
            <TimelineSignals kind="audio" :theme="workbenchTheme" :audio="signals?.audio" :from="viewport.from" :to="viewport.to" :data-from="signals?.from??viewport.from" :data-to="signals?.to??viewport.to" :selected="selectionReady" :loading="signalsLoading" :error="signalsError"/>
            <div v-for="{gap,view} in visibleGaps" :key="gap.start" class="recording-gap" :style="rangeStyle(view)" :aria-label="ui.workbench.录制空档+format(gap.start)+ui.workbench.至+format(gap.end)"/>
            <div v-if="draftView" class="draft-range" :style="rangeStyle(draftView)"/>
            <TimelineMarker v-if="inViewport(draftStart)||activeMarker==='start'" kind="start" :pending="!marksComplete" :duration="duration" @pan="panTimeline" :time="draftStart" :from="viewport.from" :to="viewport.to" :min="0" :max="draftEnd!==null&&draftEnd>0?draftEnd-.001:duration" :fps="frameRateAt(draftStart)" :disabled="!canPreview||saving" @change="moveMarkerScrub('start',$event)" @commit="commitMarkerScrub" @start="startMarkerScrub('start')" @end="finishPlaybackScrub"/>
            <TimelineMarker v-if="inViewport(draftEnd)||activeMarker==='end'" kind="end" :pending="!marksComplete" :duration="duration" @pan="panTimeline" :time="draftEnd" :from="viewport.from" :to="viewport.to" :min="draftStart!==null&&draftStart<duration?draftStart+.001:0" :max="duration" :fps="frameRateAt(draftEnd)" :disabled="!canPreview||saving" @change="moveMarkerScrub('end',$event)" @commit="commitMarkerScrub" @start="startMarkerScrub('end')" @end="finishPlaybackScrub"/>
            <div v-for="{range,index,view} in visibleRanges" :key="index" class="range-highlight" :class="{unselected:range.selected===false}" :title="ui.workbench.选段选段+(index+1)+'：'+format(range.start)+' → '+format(range.end)" :style="rangeStyle(view)"/>
            <div v-if="inViewport(position)" class="playhead" :style="{left:timelinePercent(position)+'%'}"/>
            <TimelineScrubber :key="selected" :from="viewport.from" :to="viewport.to" :duration="duration" :time="position" :disabled="!canPreview" @start="startPlaybackScrub" @change="movePlaybackScrub" @commit="commitScrub" @pan="panTimeline" @end="finishPlaybackScrub"/>
          </div>
          <TimelineSignals kind="density" :theme="workbenchTheme" :density="signals?.density" :from="viewport.from" :to="viewport.to" :data-from="signals?.from??viewport.from" :data-to="signals?.to??viewport.to" :position="position" :selected="selectionReady" :loading="signalsLoading" :error="signalsError" :disabled="!canPreview" @seek="playFrom($event,isPlaying)"/>
          </div>
          <TimelineNavigator :key="selected||'empty'" :duration="duration" :from="viewport.from" :to="viewport.to" :disabled="!canPreview" @pan="panTimeline" @start="timelineDragging=true" @end="endTimelineDrag"/>
          <div v-if="startMarked||endMarked" class="marker-summary" aria-live="polite">
            <template v-if="!marksComplete"><span>{{ ui.clipMarkers.已标记 }} {{ draftStart!==null||draftEnd!==null?format(draftStart??draftEnd):'—' }}</span><span>{{ ui.clipMarkers.再标记一个位置 }}</span></template>
            <template v-else><span class="start-color">{{ draftStart===null?ui.workbench.起点未标记或超出范围:ui.workbench.I起点+format(draftStart) }}</span><span class="end-color">{{ draftEnd===null?ui.workbench.终点未标记或超出范围:ui.workbench.O终点+format(draftEnd) }}</span><span v-if="draftDuration!==null" class="selection-duration">{{ ui.workbench.片段时长 }} {{ formatClipDuration(draftDuration) }}</span><span v-if="draftStart!==null&&draftEnd!==null&&draftEnd<=draftStart" class="invalid-range">{{ ui.workbench.终点需要晚于起点 }}</span></template>
            <button type="button" class="text-button clear-draft-marks" :disabled="saving" @click="clearDraftMarks" @keydown.stop>{{ ui.clipMarkers.清除标记 }}</button>
          </div>
          <div class="selection-controls" :class="{'recording-time-controls':positionMode==='recording'}">
            <div class="position-mode" role="group" :aria-label="ui.workbench.定位方式" @keydown.stop><button type="button" :aria-pressed="positionMode==='video'" :disabled="!selected" @click="setPositionMode('video')">{{ ui.workbench.视频时间 }}</button><button type="button" :aria-pressed="positionMode==='recording'" :disabled="!canUseRecordingTime" :title="canUseRecordingTime?ui.workbench.按录制日期和时刻定位:ui.workbench.这份素材没有可靠的开录时间" @click="setPositionMode('recording')">{{ ui.workbench.录制时间 }}</button></div>
            <button v-if="positionMode==='video'" type="button" class="button accent place-marker" :disabled="!canPreview||saving" @click="placeMarker" @keydown.stop><Flag :size="14"/>{{ marksComplete?ui.clipMarkers.重新标记:ui.clipMarkers.标记点 }}</button>
            <div v-for="which in ['start','end']" :key="which" class="marker-field">
              <label :for="'mark-'+which">{{ positionMode==='video'&&!marksComplete&&(startMarked||endMarked)?((which==='start'?startMarked:endMarked)?ui.clipMarkers.标记点:ui.clipMarkers.另一点):(which==='start'?ui.common.起点:ui.common.终点) }}</label>
              <div class="marker-input-wrap">
                <input v-if="positionMode==='video'" :id="'mark-'+which" :value="which==='start'?(startMarked?startText:''):(endMarked?endText:'')" :placeholder="which==='start'?ui.common.起点:ui.common.终点" @input="inputMark(which,$event.target.value)" @change="commitMark(which)" @keydown.enter.prevent="$event.target.blur()" :aria-label="which==='start'?ui.workbench.选段起点:ui.workbench.选段终点" :disabled="!selectionReady||saving"/>
                <RecordingTimePicker v-else :input-id="'mark-'+which" :key="selected+'-'+which" :value="which==='start'?(startMarked?startDateText:''):(endMarked?endDateText:'')" :initial="recordingInitial(which)" :min="clockBounds?toRecordingInput(clockBounds.min,false):''" :max="clockBounds?toRecordingInput(clockBounds.max,false):''" :label="which==='start'?ui.workbench.起点录制时间:ui.workbench.终点录制时间" :disabled="!canUseRecordingTime||saving" :resolve="value=>recordingMarkTime(which,value)" @apply="dragMark(which,$event);previewMark($event)" @clear="clearMark(which)"/>
                <button v-if="which==='start'?startMarked:endMarked" type="button" class="icon-button clear-marker" :aria-label="which==='start'?ui.clipMarkers.清除起点:ui.clipMarkers.清除终点" :title="which==='start'?ui.clipMarkers.清除起点:ui.clipMarkers.清除终点" :disabled="saving" @click="clearMark(which)" @keydown.stop><X :size="12"/></button>
              </div>
            </div>
            <div class="selection-actions"><button class="button" :class="selectedRanges.length?'accent':'primary'" :disabled="!canPreview||saving||draftDuration===null" @click="addRange"><Plus :size="16"/>{{ ui.workbench.添加选段 }}</button><button class="button export-selected" :class="selectedRanges.length?'primary':'accent'" :disabled="!selectedRanges.length||saving||!selected" @click="openExport"><Download :size="17"/>{{ ui.workbench.导出选段 }}<span v-if="selectedRanges.length">（{{ selectedRanges.length }}）</span></button></div>
          </div>
          <p v-if="markerError" class="position-error" role="status">{{ markerError }}</p>
        </section>
        <div ref="clipPanels" class="bottom-panels" :class="{'has-jobs':myJobs.length}" :data-tab="bottomTab"><div v-if="myJobs.length" class="bottom-switch" role="tablist" :aria-label="ui.workbench.选段与导出"><button type="button" role="tab" :aria-selected="bottomTab==='clips'" @click="bottomTab='clips'">{{ ui.workbench.选段 }} <span>({{ edit.ranges.length }})</span></button><button type="button" role="tab" :aria-selected="bottomTab==='jobs'" @click="bottomTab='jobs'">{{ ui.workbench.导出 }} <span>({{ myJobs.length }})</span></button></div><section class="clips-panel"><h2><Scissors :size="16"/>{{ ui.workbench.待导出选段 }} <span class="panel-count">({{ edit.ranges.length }})</span><small v-if="edit.ranges.length">{{ ui.workbench.已选 }} {{ selectedRanges.length }}/{{ edit.ranges.length }} · {{ formatClipDuration(rangeDuration) }}</small></h2><div v-if="edit.ranges.length" class="clip-selection-toolbar"><label><input type="checkbox" :aria-label="ui.workbench.全选选段" :checked="allRangesSelected" :indeterminate="selectedRanges.length>0&&!allRangesSelected" :disabled="saving" @change="selectAllRanges($event.target.checked)"/>{{ ui.workbench.全选 }}</label></div><div v-if="!edit.ranges.length" class="panel-empty">{{ ui.workbench.暂无选段 }}</div><div class="clip-list"><div v-for="(range,index) in edit.ranges" :key="index" class="clip-row" :class="{unselected:range.selected===false}"><input class="clip-checkbox" type="checkbox" :aria-label="ui.workbench.选择第+(index+1)+ui.workbench.个选段" :checked="range.selected!==false" :disabled="saving" @change="selectRange(index,$event.target.checked)"/><button class="clip-time" @click="playFrom(range.start,true)">{{ format(range.start) }} <span>→</span> {{ format(range.end) }}</button><div><button class="icon-button" :aria-label="ui.workbench.上移选段" :disabled="index===0||saving" @click="moveRange(index,-1)"><ChevronUp :size="15"/></button><button class="icon-button" :aria-label="ui.workbench.下移选段" :disabled="index===edit.ranges.length-1||saving" @click="moveRange(index,1)"><ChevronDown :size="15"/></button><button class="icon-button" :aria-label="ui.workbench.移除选段" :disabled="saving" @click="removeRange(index)"><X :size="16"/></button></div></div></div></section>
          <section v-if="myJobs.length" class="jobs-panel" tabindex="-1"><h2><Download :size="16"/>{{ ui.workbench.导出任务 }} <span class="panel-count">({{ myJobs.length }})</span></h2><div v-if="!myJobs.length" class="panel-empty">{{ ui.workbench.暂无导出任务 }}</div>
            <div v-for="job in myJobs" :key="job.id" class="job-row" tabindex="0" role="group" aria-haspopup="menu" :aria-label="ui.workbench.导出任务导出任务+jobDescription(job)" :data-job-id="job.id" :title="ui.workbench.右键管理导出任务" @contextmenu.prevent.stop="showJobContext($event,job)" @keydown.shift.f10.prevent.stop="showJobContext($event,job)" @keydown.context-menu.prevent.stop="showJobContext($event,job)">
              <div><LoaderCircle v-if="['running','queued','finalizing','saving','cancelling'].includes(job.status)" class="spin job-ok" :size="15"/><Check v-else-if="job.status==='done'" class="job-ok" :size="15"/><AlertCircle v-else class="job-bad" :size="15"/><span><template v-if="job.clipCount>1">{{ ui.workbench.选段 }} {{ job.clipIndex }}/{{ job.clipCount }} · </template>{{ jobStatusText(job) }}</span><small>{{ date(job.created) }}</small></div>
              <progress v-if="job.status==='running'" :value="job.progress" max="1"/><p v-if="job.status==='running'" class="job-progress-text">{{ ui.workbench.处理进度 }} {{ Math.round(job.progress*100) }}%</p>
              <p v-if="job.status==='saving'" class="job-save-hint">{{ ui.workbench.成片已编码正在写入目标文件夹 }}</p><p v-else-if="job.status==='save_failed'&&job.canRetrySave" class="job-save-hint">{{ ui.workbench.成片已暂存重试保存无需重新编码 }}</p>
              <p v-if="job.error" class="job-error">{{ job.error }}</p><p v-if="jobRetryErrors[job.id]&&jobRetryErrors[job.id]!==job.error&&job.status==='save_failed'" class="job-error" role="alert">{{ jobRetryErrors[job.id] }}</p>
              <p v-if="job.status==='done'&&job.timing" class="job-save-hint">{{ ui.workbench.本次导出详情(job.timing) }}</p>
              <p v-if="job.file" class="output-path" :title="job.file">{{ job.mode==='danmaku'?ui.workbench.弹幕版弹幕版:ui.workbench.纯净版纯净版 }}{{ job.file }}</p><p v-if="job.mode==='dual'" class="output-path" :title="job.danmaku_file">{{ ui.workbench.弹幕版弹幕版 }}{{ job.danmaku_file }}</p>
              <div v-if="job.status==='save_failed'" class="job-save-actions" @keydown.stop><button class="text-button" :disabled="!!retrySaveReason(job)" @click="retryJobSave(job)"><LoaderCircle v-if="retrySavingIds.includes(job.id)" class="spin" :size="14"/><RotateCcw v-else :size="14"/>{{ ui.workbench.重试保存 }}</button><button class="text-button" :disabled="!!retrySaveReason(job)" @click="openRetrySave(job)"><FolderOpen :size="14"/>{{ ui.workbench.更换保存位置更换保存位置 }}</button></div>
              <button v-if="job.status==='save_failed'" type="button" class="text-button" :disabled="retryExportIds.includes(job.id)||retrySavingIds.includes(job.id)" @click="abandonExport(job)">{{ ui.workbench.放弃这次导出 }}</button>
              <p v-if="job.status==='save_failed'&&job.canRetrySave!==true" class="job-save-hint">{{ retrySaveReason(job) }}</p>
              <p v-if="job.hasProcessingRecovery&&['failed','interrupted'].includes(job.status)" class="job-save-hint">{{ job.savedExportSteps>0?ui.workbench.导出步骤可复用(job.savedExportSteps):ui.workbench.导出恢复说明 }}</p>
              <div v-if="job.canRetryExport" class="job-save-actions" @keydown.stop><button class="text-button" :disabled="retryExportIds.includes(job.id)" @click="retryExportJob(job)"><RotateCcw :size="14"/>{{ job.status==='save_failed'?ui.workbench.从原素材重新导出:job.hasProcessingRecovery?ui.workbench.继续导出:ui.workbench.重试导出 }}</button></div>
              <p v-if="job.automaticRetries>0&&job.status==='running'" class="job-save-hint">{{ ui.workbench.已尝试自动恢复 }} {{ job.automaticRetries }} {{ ui.workbench.次 }}</p>
              <div v-if="job.hasRetainedFiles&&['failed','interrupted','save_failed'].includes(job.status)" class="job-save-actions" @keydown.stop><button class="text-button" @click="openFolder({recoveryJobId:job.id})"><FolderOpen :size="14"/>{{ ui.workbench.查看暂存文件 }}</button></div>
              <div v-if="job.status==='done'" class="download-links" @keydown.stop><button class="text-button" @click="openFolder({jobId:job.id})"><FolderOpen :size="14"/>{{ ui.workbench.打开文件夹 }}</button></div>
              <p v-if="quickPublications.has(job.id)" class="job-save-hint" :data-quick-publish-status="quickPublications.get(job.id).status" role="status">
                {{ ui.autoPost.快速投稿 }} · {{ quickPublications.get(job.id).transfer ? publicationTransferLabel(quickPublications.get(job.id).transfer) : publicationStatus(quickPublications.get(job.id).status) }}
              </p>
            </div>
          <button v-if="jobHistoryCursor" type="button" class="button subtle small" :disabled="loadingJobHistory" @click="loadJobHistory">{{ ui.workbench.加载更早导出记录 }}</button></section></div>
        <section v-if="autoPostJobs.length" class="auto-post-jobs" :aria-label="ui.autoPost.自动投稿">
          <h2><Download :size="16" aria-hidden="true"/>{{ ui.autoPost.自动投稿 }}</h2>
          <div v-for="posting in autoPostJobs" :key="posting.id" class="job-row" :data-auto-post-status="posting.status">
            <div>
              <strong>{{ posting.title }}</strong>
              <small v-if="posting.retry">{{ publicationRetryLabel(posting.retry, retryClock, posting.transfer) }}</small>
              <small v-else role="status">{{ posting.transfer ? publicationTransferLabel(posting.transfer) : publicationStatus(posting.stage || posting.status) }}</small>
            </div>
            <p v-if="posting.mode==='dual'" class="job-save-hint">
              {{ posting.parts?.length ? posting.parts.map((part,index)=>ui.autoPost.分P标题(index+1,part.title)).join(' · ') : ui.autoPost.分P预览 }}
            </p>
            <progress v-if="posting.status==='uploading'&&!posting.retry&&Number.isFinite(posting.progress)" :value="posting.progress" max="1" :aria-label="ui.autoPost.上传中"/>
            <p v-if="posting.error" class="job-error">{{ posting.error }}</p>
            <p v-if="posting.bvid || posting.aid" class="job-save-hint">{{ ui.autoPost.稿件编号(posting.bvid || posting.aid) }}</p>
            <p v-if="posting.status==='uncertain'" class="job-save-hint">{{ ui.autoPost.请到创作中心确认 }}</p>
            <button v-if="posting.error || posting.bvid || posting.aid" type="button" class="text-button" @click="copyPublicationDiagnostic(posting)">复制投稿诊断</button>
            <button v-if="posting.canRetry" type="button" class="text-button" :disabled="retryAutoPostIds.includes(posting.session)" @click="retryAutoPost(posting)">
              <LoaderCircle v-if="retryAutoPostIds.includes(posting.session)" :size="14" class="spin" aria-hidden="true"/>
              <RotateCcw v-else :size="14" aria-hidden="true"/>{{ ui.autoPost.重试 }}
            </button>
          </div>
        </section>
        <div v-if="activeSession" class="archive-line"><button class="text-button" :title="ui.workbench.打开完整素材导出目录" @click="openFolder({kind:'full'})"><FolderOpen :size="16"/>{{ ui.workbench.完整素材 }}</button></div>
        <section v-if="activeSession&&(hasPreparationWork(selectedPreparation)||preparationErrors[activeSession.id])" class="preparation-panel" :class="{'is-expanded':preparationExpanded}" :aria-label="ui.workbench.后台预处理" :data-preparation-status="selectedPreparation?.status||'none'">
          <div class="preparation-summary"><span class="preparation-state" role="status" :title="selectedLivePreparation?.note"><LoaderCircle v-if="selectedLivePreparation?.active||activeSession.status==='finished'&&selectedPreparation?.status==='preparing'" class="spin" :size="14"/><Check v-else-if="selectedPreparation?.status==='ready'" :size="14"/><span>{{ selectedLivePreparation?.label||(activeSession.status==='finished'?preparationStatus(selectedPreparation):ui.workbench.录制完成后可预处理) }}</span></span><span v-if="preparationExpanded&&selectedPreparation?.totalSeconds>0&&selectedPreparation?.status!=='exported'" class="preparation-duration">{{ format(Math.min(selectedPreparation.preparedSeconds||0,selectedPreparation.totalSeconds)) }} / {{ format(selectedPreparation.totalSeconds) }}</span><span v-if="preparationExpanded&&selectedPreparation?.bytes>0" class="preparation-space">{{ ui.workbench.缓存 }} {{ formatBytes(selectedPreparation.bytes) }}</span><div v-if="preparationExpanded&&selectedPreparationAction&&activeSession.status==='finished'" class="preparation-actions" @keydown.stop><button class="text-button" :disabled="!!selectedPreparationBlock" :title="selectedPreparationBlock" @click="actPreparation(activeSession)"><LoaderCircle v-if="preparationBusyIds.includes(activeSession.id)" class="spin" :size="14"/><Pause v-else-if="selectedPreparationAction==='pause'" :size="14"/><RotateCcw v-else-if="selectedPreparation?.status==='error'" :size="14"/><Play v-else :size="14"/>{{ preparationActionLabel(selectedPreparation) }}</button></div></div>
          <progress v-if="preparationExpanded&&selectedPreparation&&selectedPreparation.totalSeconds>0&&!['ready','exported'].includes(selectedPreparation.status)" :aria-label="ui.workbench.后台预处理进度" :value="preparationProgress(selectedPreparation)" max="1"/>
          <p v-if="preparationErrors[activeSession.id]||selectedPreparation?.error" class="preparation-note preparation-error" role="alert">{{ preparationErrors[activeSession.id]||selectedPreparation.error }}</p>
          <p v-else-if="selectedLivePreparation?.waitingNotice" class="preparation-note">{{ selectedLivePreparation.note }}</p>
          <p v-else-if="preparationExpanded&&activeSession.status==='finished'&&preparationReason(selectedPreparation)" class="preparation-note" :class="{'preparation-error':selectedPreparation?.status==='error'}">{{ preparationReason(selectedPreparation) }}</p>
        </section>
        </div>
      </main>
      <aside id="danmaku-panel" v-show="danmakuVisible" class="danmaku-panel">
        <div class="message-stream" :inert="showingExcluded">
          <div class="message-controls">
            <div class="message-tools">
              <button ref="searchButton" type="button" class="button message-find" :aria-expanded="!!(searchOpen||query)" aria-controls="message-search" @pointerdown.prevent @click="toggleSearch"><Search :size="15"/>搜索</button>
              <button type="button" class="button message-add" :disabled="!canPreview||saving" @click="openCustom()"><Send :size="15"/>添加弹幕</button>
            </div>
            <div v-if="searchOpen||query" class="search-input">
              <Search :size="17" aria-hidden="true"/>
              <input id="message-search" v-model="query" :aria-label="ui.workbench.搜索弹幕" :placeholder="ui.workbench.搜索弹幕或发送者" @input="searchChanged" @keydown.esc.stop.prevent="collapseSearch" @blur="!query&&(searchOpen=false)"/>
              <button v-if="query" type="button" class="icon-button" :aria-label="ui.workbench.清除搜索" @pointerdown.prevent @click="collapseSearch"><X :size="15"/></button>
            </div>
            <div v-if="searching" class="message-search-scope">
              <h2>{{ ui.workbench.全场搜索结果 }}</h2>
              <div class="message-search-filters" role="group" :aria-label="ui.workbench.记录类型" @keydown.stop>
                <label class="checkbox"><input v-model="searchChat" type="checkbox" @change="searchChanged"/>{{ ui.workbench.弹幕 }}</label>
                <label class="checkbox"><input v-model="searchGifts" type="checkbox" @change="searchChanged"/>{{ ui.gifts.礼物 }}</label>
              </div>
            </div>
            <template v-else>
              <div class="message-modes" role="group" :aria-label="ui.workbench.记录类型" @keydown.stop>
                <button type="button" :aria-pressed="!showGiftList" @click="changeGiftList(false)"><MessageSquareText :size="15" aria-hidden="true"/>{{ ui.workbench.弹幕 }}</button>
                <button type="button" :aria-pressed="showGiftList" @click="changeGiftList(true)"><Gift :size="15" aria-hidden="true"/>{{ ui.gifts.礼物 }}</button>
              </div>
              <div class="message-follow-control">
                <label><input v-model="followMessages" type="checkbox" @change="searchChanged"/>{{ ui.workbench.跟随播放位置 }}</label>
                <div v-if="followMessages&&messageFollowPaused" class="message-follow-paused">
                  <span role="status">{{ ui.workbench.正在浏览历史 }}</span>
                  <button type="button" class="text-button" @click="resumeMessageFollow">{{ ui.workbench.回到播放位置 }}</button>
                </div>
              </div>
            </template>
          </div>
          <div v-if="activeSenderFilter" class="sender-filter">
            <span>{{ ui.workbench.只看 }}{{ activeSenderFilter.name }}</span><button type="button" class="text-button" :aria-label="ui.workbench.清除发送者筛选" @click="clearSenderFilter">{{ ui.workbench.清除筛选 }}</button>
            <small v-if="senderWarning" role="status">{{ senderWarning }}</small>
          </div>
          <div class="message-browser" :class="{'message-searching':searching}">
            <VirtualMessageList ref="messageList" :rows="visibleMessages" :automatic="followMessageList&&!messageFollowPaused" :busy="messageLoading" :has-before="messagePage.hasBefore" :has-after="messagePage.hasAfter||!emptySearch&&!followMessageList&&['recording','waiting'].includes(activeSession?.status)" @time="syncMessageBrowseTime" @manual="manualMessageScroll" @page="loadMessagePage">
              <template #empty>
                <div v-if="!messageLoading&&!emptySearch" class="danmaku-empty"><Radio :size="28"/><strong>{{ searching?ui.workbench.没有匹配记录:showGiftList?ui.workbench.暂无礼物:ui.workbench.暂无弹幕 }}</strong></div>
              </template>
              <template #default="{message}">
                <div :id="'danmaku-'+message.id" class="danmaku-row" :class="{
                  'message-chat':message.type==='d', 'message-gift':message.type==='gift'||message.type==='guard',
                  'super-chat':message.type==='sc', lottery:message.type==='lottery',
                  excluded:excluded.has(message.id), highlighted:highlighted.has(message.id),
                  current:isCurrentMessage(message)
                }" @contextmenu.prevent.stop="showMessageContext($event,message)" @keydown.shift.f10.prevent.stop="showMessageContext($event,message)" @keydown.context-menu.prevent.stop="showMessageContext($event,message)">
                  <div class="message-main">
                    <button type="button" class="message-content" @click="playFrom(message.time,false)" @keydown.space.stop>
                      <MessageBody :message="message" :pattern="searchPattern" :highlighted="highlighted.has(message.id)"/>
                    </button>
                    <div v-if="message.type==='lottery'" class="lottery-row-footer">
                      <span :title="ui.workbench.仅记录不导出">{{ lotteryCountLabel(message) }}</span>
                      <button type="button" class="text-button lottery-open" @click="openLottery(message)" @keydown.space.stop>{{ ui.workbench.查看中奖名单 }}</button>
                    </div>
                  </div>
                  <button v-if="excluded.has(message.id)&&message.type!=='lottery'" type="button" class="text-button message-restore" :aria-label="ui.workbench.弹幕操作标签(ui.workbench.恢复, message.text)" :title="ui.workbench.恢复到剪辑" :disabled="saving" @click="changeExclusion(message.id)" @keydown.space.stop>{{ ui.workbench.恢复 }}</button>
                  <button v-else type="button" class="icon-button message-more" :aria-label="ui.workbench.记录操作+message.text" :title="ui.workbench.记录操作" aria-haspopup="menu" @click="showMessageContext($event,message)" @keydown.space.stop><MoreHorizontal :size="16"/></button>
                </div>
              </template>
            </VirtualMessageList>
            <MessageTimeNavigator :key="selected" :from="messageRange.from" :to="messageRange.to" :time="messageBrowseTime" :disabled="!selectionReady||duration<=0" @start="startMessageNavigation" @preview="previewMessageNavigation" @seek="jumpMessages" @cancel="stopMessageDrag"/>
          </div>
        </div>
        <ExcludedMessages v-if="showingExcluded" :key="selected" :session="selected" :ids="edit.excluded"
          :edits="edit.messageEdits" :busy="saving||!selectionReady" @restore="restoreExcluded" @close="closeExcluded"/>
        <div v-if="edit.excluded.length" class="danmaku-footer">
          <button ref="excludedToggle" type="button" class="text-button excluded-toggle" :aria-expanded="showingExcluded"
            :title="showingExcluded?ui.messages.返回列表:ui.messages.已排除的弹幕与礼物"
            @click="showingExcluded=!showingExcluded" @keydown.space.stop>
            <span aria-live="polite">{{ ui.workbench.已排除 }} {{ edit.excluded.length }} {{ ui.common.条 }}</span>
            <ChevronDown v-if="showingExcluded" :size="14" aria-hidden="true"/><ChevronUp v-else :size="14" aria-hidden="true"/>
          </button>
          <button v-if="lastExcludedId" type="button" class="text-button message-undo"
            :title="ui.workbench.撤销最近一次排除" :aria-label="ui.workbench.撤销最近一次排除"
            :disabled="saving||!selectionReady" @click="restoreExcluded(lastExcludedId)" @keydown.space.stop>
            <Undo2 :size="14" aria-hidden="true"/>{{ ui.workbench.撤销 }}
          </button>
        </div>
      </aside>
    </div>
    <footer class="statusbar" :class="{'edit-recovery':unsavedEdit&&!saving}">
      <button type="button" class="statusbar-contact" aria-haspopup="dialog" @click="openAbout"><MessagesSquare :size="14" aria-hidden="true"/>{{ ui.workbench.联系我们 }}</button>
      <div v-if="saving||selected" class="edit-save-status" @keydown.space.stop>
        <template v-if="editConflict&&!saving">
          <span role="status">{{ editConflict==='overlap'?ui.workbench.剪辑同项冲突:ui.workbench.其他窗口已修改剪辑 }}</span>
          <button type="button" class="text-button" @click="resolveConflict(false)">{{ ui.workbench.采用最新剪辑 }}</button>
          <button type="button" class="text-button" @click="resolveConflict(true)">{{ editConflict==='overlap'?ui.workbench.冲突项采用草稿:ui.workbench.合并本地草稿 }}</button>
        </template>
        <template v-else>
          <CircleCheck v-if="!saving&&!unsavedEdit" :size="14" aria-hidden="true"/><span>{{ saving?ui.workbench.正在保存剪辑:unsavedEdit?ui.workbench.有未保存剪辑:ui.workbench.剪辑自动保存 }}</span>
          <button v-if="unsavedEdit&&!saving" type="button" class="text-button" @click="retryEditSave">{{ ui.workbench.重试保存剪辑 }}</button>
        </template>
      </div>
    </footer>
    <DismissibleNotice v-if="notice" :key="noticeSequence" class="toast" @dismiss="notice=''" :class="noticeKind" role="status"><Check v-if="noticeKind==='success'" :size="18"/><AlertCircle v-else :size="18"/><span>{{ notice }}</span><template v-if="activeAction"><button v-if="activeAction.time!=null" type="button" class="custom-notice-action" @click="previewCustom">试看效果</button><button type="button" class="custom-notice-action" :disabled="saving" @click="undoCustom">撤销</button></template></DismissibleNotice>
    <div
      v-if="anchorMenu&&activeAnchorMenuItem"
      ref="anchorMenuElement"
      class="session-context anchor-context"
      role="menu"
      tabindex="-1"
      :aria-label="ui.anchors.主播操作"
      :style="{left:anchorMenu.x+'px',top:anchorMenu.y+'px'}"
      @pointerdown.stop
      @keydown.up.prevent="messageMenuKey"
      @keydown.down.prevent="messageMenuKey"
      @keydown.esc.stop.prevent="closeAnchorContextWithFocus"
      @keydown.tab="closeAnchorContextWithFocus"
    >
      <button v-if="canConfigureAutoPost(activeAnchorMenuItem)" type="button" role="menuitem" @click="openAutoPostSettings(activeAnchorMenuItem)">
        <Settings :size="16" aria-hidden="true"/>{{ ui.autoPost.设置 }}
      </button>
      <button
        type="button"
        role="menuitem"
        class="context-danger"
        :disabled="roomBusyIds.includes(activeAnchorMenuItem.key)||!roomAvailable(activeAnchorMenuItem,state.recorder)"
        @click="requestRemove(activeAnchorMenuItem)"
      ><Trash2 :size="16" aria-hidden="true"/>{{ ui.anchors.移除监控操作 }}</button>
    </div>
    <div v-if="messageMenu" class="session-context message-context" role="menu" :aria-label="ui.workbench.记录操作" :style="{left:messageMenu.x+'px',top:messageMenu.y+'px'}" @pointerdown.stop @keydown.up.prevent="messageMenuKey" @keydown.down.prevent="messageMenuKey"><template v-if="messageMenu.message.type==='lottery'"><button role="menuitem" @click="openLottery(messageMenu.message)"><Trophy :size="16"/>{{ ui.workbench.查看中奖名单 }}</button><button role="menuitem" @click="openLottery(messageMenu.message,true)"><Pencil :size="16"/>{{ ui.workbench.编辑奖品备注 }}</button></template><template v-else><template v-if="messageMenu.message.type==='d'"><template v-if="messageMenu.message.custom"><button role="menuitem" :disabled="saving" @click="openCustom(messageMenu.message)"><Pencil :size="16"/>编辑自定义弹幕</button><button role="menuitem" :disabled="saving" @click="deleteCustom(messageMenu.message)"><Trash2 :size="16"/>删除自定义弹幕</button></template><template v-else><button role="menuitem" :disabled="!senderFilterFor(messageMenu.message)" :title="senderFilterFor(messageMenu.message)?'':ui.workbench.这条弹幕没有可区分的发送者信息" @click="filterSender(messageMenu.message)"><Search :size="16"/>{{ ui.workbench.只看此人弹幕 }}</button><button role="menuitem" :disabled="saving" @click="openMessageEditor(messageMenu.message)"><Pencil :size="16"/>{{ ui.workbench.编辑文本 }}</button></template><button role="menuitem" :disabled="saving" @click="toggleHighlight(messageMenu.message)"><span aria-hidden="true">✦</span>{{ highlighted.has(messageMenu.message.id)?ui.workbench.取消突出显示:ui.workbench.突出显示此条弹幕 }}</button></template><button role="menuitem" :disabled="saving" @click="changeExclusion(messageMenu.message.id);closeContext()"><Trash2 :size="16"/>{{ excluded.has(messageMenu.message.id)?ui.workbench.恢复此条弹幕:ui.workbench.从剪辑中排除此条 }}</button></template></div>
    <div v-if="sessionMenu" class="session-context" role="menu" :aria-label="ui.workbench.素材操作" :style="{left:sessionMenu.x+'px',top:sessionMenu.y+'px'}" @pointerdown.stop>
      <button role="menuitem" :disabled="!!fullExportBlock(sessionMenu.session)" :title="fullExportBlock(sessionMenu.session)" @click="openFullExport(sessionMenu.session)"><Download :size="16"/>{{ ui.workbench.导出完整素材 }}</button>
      <p v-if="fullExportBlock(sessionMenu.session)" class="context-hint">{{ fullExportBlock(sessionMenu.session) }}</p>
      <button role="menuitem" :disabled="!!preparationActionBlock(sessionMenu.session,menuScopeAction)" :title="preparationActionBlock(sessionMenu.session,menuScopeAction)" @click="actPreparation(sessionMenu.session,menuScopeAction)">
        <Scissors v-if="menuScopeAction==='selection'" :size="16"/><Film v-else :size="16"/>{{ menuScopeAction==='selection'?ui.preparation.仅预处理已选片段:ui.preparation.整场预处理 }}
      </button>
      <button v-if="menuPreparationAction" role="menuitem" :disabled="!!preparationActionBlock(sessionMenu.session,menuPreparationAction)" :title="preparationActionBlock(sessionMenu.session,menuPreparationAction)" @click="actPreparation(sessionMenu.session,menuPreparationAction)">
        <Pause v-if="menuPreparationAction==='pause'" :size="16"/><Play v-else :size="16"/>{{ preparationActionLabel(menuPreparation,true) }}
      </button>
      <p v-if="!preparationEnabled&&menuScopeAction==='full'" class="context-hint">{{ ui.workbench.请在设置中开启后台预处理 }}</p>
      <button role="menuitem" :class="{'context-danger':!cleanupAfterPublication.has(sessionMenu.session.id)}" @click="requestDelete(sessionMenu.session)"><Trash2 :size="16"/>{{ cleanupAfterPublication.has(sessionMenu.session.id)?ui.workbench.素材清理进度查看:ui.workbench.删除素材 }}</button>
    </div>
    <div v-if="jobMenu" class="session-context job-context" role="menu" :aria-label="ui.workbench.导出任务操作" tabindex="-1" :style="{left:jobMenu.x+'px',top:jobMenu.y+'px'}" @pointerdown.stop @keydown.up.prevent="messageMenuKey" @keydown.down.prevent="messageMenuKey">
      <button v-if="canQuickPublish(jobMenuTarget)" type="button" role="menuitem" @click="openQuickPublish(jobMenuTarget)"><PlatformBadge platform="bilibili" compact decorative/>{{ ui.autoPost.快速投稿 }}</button>
      <button v-if="jobMenuTarget?.status==='done'" type="button" role="menuitem" @click="openFolder({jobId:jobMenuTarget.id});closeContext()"><FolderOpen :size="16" aria-hidden="true"/>{{ ui.workbench.打开文件夹 }}</button>
      <button v-if="['queued','running','finalizing','cancelling','saving'].includes(jobMenuTarget?.status)" role="menuitem" :disabled="!!jobCancellationBlock(jobMenuTarget)" :title="jobCancellationBlock(jobMenuTarget)" @click="cancelJob(jobMenuTarget)"><X :size="16"/>{{ ui.workbench.取消导出 }}</button>
      <button role="menuitem" class="context-danger" :disabled="!!jobRemovalBlock(jobMenuTarget)" @click="requestJobDelete(jobMenuTarget)"><Trash2 :size="16"/>{{ ui.workbench.删除导出任务删除导出任务 }}</button>
      <p v-if="jobRemovalBlock(jobMenuTarget)" class="context-hint">{{ jobRemovalBlock(jobMenuTarget) }}</p>
    </div>
    <WarningDialog v-if="cacheWarningVisible" prefix="cache-warning" :title="ui.cacheWarning.标题"
      :description="ui.cacheWarning.占用提醒(formatBytes(state.preparation.cache.usedBytes,1000),cacheWarningDisplayGB)"
      :note="ui.cacheWarning.继续处理说明" :action-text="ui.cacheWarning.去清理"
      :dismiss-text="cacheWarningBusy?ui.common.正在保存:ui.cacheWarning.已知晓"
      :busy="cacheWarningBusy" :error="cacheWarningError" @acknowledge="acknowledgeCacheWarning"/>
    <WarningDialog v-if="cookieWarningVisible" :key="cookieWarning.generation" prefix="cookie-warning"
      :title="ui.credentials.失效提醒标题(platformLabel(cookieWarning.platform))"
      :description="ui.credentials.继续录制+ui.credentials.失效说明"
      :action-text="ui.credentials.前往Cookie设置" :dismiss-text="ui.credentials.我已知晓"
      :busy="cookieWarningBusy" :error="cookieWarningError" @acknowledge="acknowledgeCookieWarning"/>
    <UpdatePrompt :state="state.updates" :blocked="!!modal||!!sessionMenu||!!jobMenu||cacheWarningVisible||cookieWarningVisible" @changed="state.updates=$event" @started="tell($event,'success')" @manage="openUpdateSettings"/>
    <div v-if="modal" class="modal-backdrop" @pointerdown.capture="modalBackdropClick.pointerDown" @pointermove.capture="modalBackdropClick.pointerMove" @pointerup.capture="modalBackdropClick.pointerUp" @pointercancel.capture="modalBackdropClick.reset" @click.self="dismissModalFromBackdrop"><section class="modal" :class="{'custom-modal':modal==='custom-message','danmaku-style-modal':modal==='danmaku-style'||modal==='gift-appearance','settings-modal':modal==='settings'}" :role="confirmation?'alertdialog':'dialog'" aria-modal="true" :aria-label="modalTitle"><button class="icon-button close-modal" :aria-label="ui.workbench.关闭窗口" :disabled="modalBusy" @click="closeModal"><X :size="20"/></button>
      <template v-if="confirmation"><h2><Trash2 :size="22"/>{{ modalTitle }}</h2>
        <template v-if="modal==='remove-room'"><p>{{ ui.workbench.确认移除 }}{{ confirmTarget.name||ui.workbench.这位主播 }}{{ ui.workbench.的监控 }}</p><p>{{ ui.workbench.移除主播影响 }}</p></template>
        <template v-else-if="modal==='delete-job'">
          <p class="confirm-meta">{{ jobDeleteTarget?jobDescription(jobDeleteTarget):'' }}</p>
          <label v-if="!abandonSave" class="checkbox"><input type="checkbox" v-model="jobDeleteRecordOnly" :disabled="modalBusy"/>{{ ui.workbench.仅移除任务记录保留现有文件 }}</label>
          <p v-if="abandonSave">{{ ui.workbench.确认放弃导出 }}</p><p v-else-if="jobDeleteRecordOnly">{{ ui.workbench.移除导出记录确认 }}</p><p v-else>{{ ui.workbench.永久删除导出确认 }}</p><p class="muted">{{ ui.workbench.原始录像原始弹幕和剪辑选段保留 }}</p>
          <p v-if="jobPreviewLoading&&!jobDeleteRecordOnly" class="job-delete-loading" role="status"><LoaderCircle class="spin" :size="16"/>{{ ui.workbench.正在核对导出文件 }}</p>
          <template v-if="jobDeletePreview&&!jobDeleteRecordOnly"><ul v-if="jobDeletePreview.files.length" class="job-delete-files" :aria-label="ui.workbench.将删除的导出文件"><li v-for="file in jobDeletePreview.files" :key="file.path"><code>{{ file.path }}</code><span>{{ file.exists===false?ui.workbench.文件已不存在仅清理对应记录:Number.isFinite(file.size)?formatBytes(file.size):ui.workbench.将永久删除 }}</span></li></ul><p v-else-if="!jobDeletePreview.blocked" class="muted">{{ ui.workbench.无成片仅清理记录 }}</p></template>
          <p v-if="jobDeleteError" class="inline-warning" role="alert">{{ jobDeleteError }}</p>
          <p v-if="jobDeletePreview?.preserved?.length&&!jobDeleteRecordOnly" class="muted">{{ ui.workbench.保留其他任务文件 }}</p>
          <p v-if="jobDeleteBlock&&!jobPreviewLoading" class="inline-warning">{{ jobDeleteBlock }}</p>
          <button v-if="!jobDeleteRecordOnly&&!jobPreviewLoading&&!modalBusy&&(!jobDeletePreview||jobDeletePreview.blocked)" class="button small" @click="loadJobDeletePreview()">{{ ui.workbench.重新核对文件 }}</button>
        </template>
        <template v-else-if="modal==='delete-session'"><p>{{ confirmAfterPublication?ui.workbench.排队清理确认(confirmTarget.title):ui.workbench.确认删除+confirmTarget.title+'」？' }}</p><p class="confirm-meta">{{ date(confirmTarget.created) }} · {{ format(confirmTarget.duration) }}</p><p>{{ confirmAfterPublication?ui.workbench.投稿后清理说明:ui.workbench.永久删除素材确认 }}</p><p class="muted">{{ ui.workbench.已导出的成片保留 }}</p><p v-if="materialDeleteError" class="inline-warning" role="alert">{{ materialDeleteError }}</p><p v-if="deleteBlock" class="inline-warning">{{ deleteBlock }}</p></template>
        <div class="confirm-actions"><button class="button" :class="{'job-delete-cancel':modal==='delete-job'}" :disabled="modalBusy" @click="closeModal">{{ ui.common.取消 }}</button><button class="button danger" :disabled="modalBusy||!!(modal==='delete-job'?jobDeleteBlock:deleteBlock)" @click="modal==='delete-job'?confirmJobRemoval():confirmRemoval()"><LoaderCircle v-if="modalBusy" class="spin" :size="16"/>{{ modal==='delete-job'&&jobDeleteRecordOnly?ui.workbench.确认移除记录:modal==='remove-room'?ui.common.确认移除:confirmAfterPublication?ui.workbench.投稿结束后清理:ui.workbench.确认永久删除 }}</button></div>
      </template>
      <template v-else-if="modal==='choose-room'"><h2><Radio :size="22"/>{{ ui.workbench.选择主播 }}</h2>
        <p v-if="roomChoice.candidates.length>1">{{ ui.workbench.找到同号房间请选择主播 }}</p><p v-else>{{ ui.workbench.请确认要添加的主播 }}</p>
        <p v-if="roomChoice.unavailable?.length" class="inline-warning">{{ roomChoice.unavailable.map(platformLabel).join('、') }}{{ ui.workbench.暂时无法查询可重试或使用完整链接 }}</p>
        <div class="room-choice-options" role="radiogroup" :aria-label="ui.workbench.选择直播间"><label v-for="room in roomChoice.candidates" :key="room.platform" class="room-choice-option" :class="{chosen:roomChoicePlatform===room.platform}"><input v-model="roomChoicePlatform" type="radio" name="room-platform" :value="room.platform" :disabled="modalBusy" :aria-label="platformLabel(room.platform)+' · '+room.name"/><PlatformBadge :platform="room.platform" compact/><span><strong>{{ room.name }}</strong><small>{{ room.roomNumber }} · {{ room.streaming?ui.workbench.直播中:ui.workbench.未开播 }}</small><small v-if="room.title" class="room-choice-title" :title="room.title">{{ room.title }}</small></span></label></div>
        <p v-if="roomChoiceError" class="inline-warning" role="alert">{{ roomChoiceError }}</p>
        <div class="confirm-actions"><button class="button" :disabled="modalBusy" @click="closeModal">{{ ui.common.取消 }}</button><button class="button primary" :disabled="modalBusy||!roomChoicePlatform" @click="confirmRoomChoice"><LoaderCircle v-if="modalBusy" class="spin" :size="16"/>{{ ui.workbench.确认添加 }}</button></div>
      </template>
      <template v-else-if="modal==='auto-post'&&autoPostAnchor">
        <h2>{{ ui.autoPost.设置 }}</h2>
        <p class="export-target">{{ autoPostAnchor.name }}</p>
        <AutoPostSettings :anchor="autoPostAnchor" @busy="modalBusy=$event" @saved="saveAutoPostSettings" @close="closeModal"/>
      </template>
      <template v-else-if="modal==='quick-publish'&&quickPublishTarget">
        <h2><PlatformBadge platform="bilibili" compact decorative/>{{ ui.autoPost.快速投稿 }}</h2>
        <QuickPublish :job-id="quickPublishTarget" @busy="modalBusy=$event" @close="closeModal" @changed="refresh"/>
      </template>
      <template v-else-if="modal==='lottery' && lotteryTarget"><h2><Trophy :size="23"/>{{ lotteryEditing?ui.workbench.编辑奖品备注:ui.workbench.天选时刻中奖名单 }}</h2><LotteryPanel :record="lotteryTarget.record" :editing="lotteryEditing" :busy="modalBusy" :loading="lotteryLoading" :error="lotteryError" @save="saveLotteryRemark" @edit="lotteryEditing=true;lotteryError=''" @refresh="refreshLotteryDetail" @close="closeModal"/></template>
      <template v-else-if="modal==='custom-message' && customTarget"><h2><Send :size="20"/>{{ modalTitle }}</h2><CustomMessageEditor :target="customTarget" :duration="duration" :busy="modalBusy" @save="saveCustom" @close="closeModal"/></template>
      <template v-else-if="modal==='edit-message' && messageEditTarget"><h2>{{ ui.workbench.编辑文本 }}</h2><MessageTextEditor :message="messageEditTarget.message" :busy="modalBusy" @save="saveMessageText" @close="closeModal"/></template>
      <template v-else-if="modal==='danmaku-style'"><h2><Settings :size="23"/>{{ ui.workbench.调整弹幕样式 }}</h2><DanmakuStyleSettings :style="state.danmakuStyle" :highlight-style="state.highlightStyle" :font="state.danmakuFont" :rate="state.danmakuPerSecond??50" @changed="applyDanmakuSettings" @busy="modalBusy=$event" @close="closeModal"/></template>
      <GiftAppearanceSettings v-else-if="modal==='gift-appearance'" :appearance="state.giftAppearance" :gift-style="state.giftStyle"
        @changed="state.giftAppearance=$event" @busy="modalBusy=$event" @close="closeModal"/>
      <template v-else-if="modal==='recording-style'"><h2><Settings :size="23"/>{{ ui.workbench.调整录制样式 }}</h2><RecordingSettings :preview-timestamp="state.previewTimestamp===true" :preview-timestamp-style="state.previewTimestampStyle" :preview-timestamp-position="state.previewTimestampPosition" :recording-style="state.recordingStyle" :gift-style="state.giftStyle" @changed="state.previewTimestamp=$event.previewTimestamp;state.previewTimestampStyle=$event.previewTimestampStyle;state.previewTimestampPosition=$event.previewTimestampPosition;state.recordingStyle=$event.recordingStyle;state.giftStyle=$event.giftStyle" @busy="modalBusy=$event" @close="closeModal"/></template>
      <template v-else-if="modal==='xiaohongshu-cookie-notice'">
        <h2><PlatformBadge platform="xiaohongshu" compact decorative/>{{ ui.credentials.小红书采集提示标题 }}</h2>
        <p>{{ ui.credentials.小红书采集提示内容 }}</p>
        <div class="confirm-actions"><button type="button" class="button" @click="settingsTab='advanced';cookieSettingsPlatform='xiaohongshu';modal='cookie-management'">{{ ui.credentials.去填写小红书Cookie }}</button><button type="button" class="button primary" @click="closeModal">{{ ui.credentials.我已知晓 }}</button></div>
      </template>
      <template v-else-if="modal==='cookie-management'"><h2><Settings :size="23"/>{{ ui.common.Cookie管理 }}</h2><PlatformCredentials :initial-platform="cookieSettingsPlatform" @busy="modalBusy=$event" @close="closeModal"/></template>
      <SettingsLayout v-else-if="modal==='settings'" v-model="settingsTab" :has-general="isDesktop||!!state.recorder.policy"
        :has-update="!!state.updates?.candidate&&!state.updates.ignored">
          <template #styles>
            <section class="danmaku-style-entry"><div><strong>{{ ui.workbench.弹幕样式 }}</strong><p class="settings-style-summary"><span>{{ state.danmakuFont?.family||ui.common.默认字体 }} · {{ ui.workbench.字号 }} {{ normalizedDanmakuStyle(state.danmakuStyle).size.toFixed(1) }} {{ ui.workbench.倍 }}</span><span>{{ ui.workbench.不透明度 }} {{ state.danmakuStyle?.opacity??100 }}% · {{ ui.workbench.速度 }} {{ (state.danmakuStyle?.speed??1).toFixed(1) }} {{ ui.workbench.倍 }} · {{ state.danmakuStyle?.fps??60 }} {{ ui.workbench.帧 }}</span></p></div><button class="button open-danmaku-style" :disabled="modalBusy" @click="modal='danmaku-style'"><Settings :size="16"/>{{ ui.workbench.调整弹幕样式 }}</button></section>
            <section class="danmaku-style-entry"><div><strong>{{ ui.common.录制样式 }}</strong><p class="settings-style-summary"><span>{{ ui.workbench.独立摄像头 }}{{ recordingStyleSummary }}</span><span>{{ ui.workbench.时间戳 }}{{ state.previewTimestamp?timestampStyleSummary+' · '+timestampPositionSummary:ui.common.关闭 }}</span></p></div><button class="button open-recording-style" :disabled="modalBusy" @click="modal='recording-style'"><Settings :size="16"/>{{ ui.workbench.调整录制样式 }}</button></section>
            <section class="danmaku-style-entry"><div><strong>礼物样式</strong><p class="settings-style-summary">普通礼物和上舰图标 · 醒目留言背景</p></div><button class="button open-gift-appearance" :disabled="modalBusy" @click="modal='gift-appearance'"><Gift :size="16"/>调整礼物样式</button></section>
            <section class="inline-themes" :aria-label="themeCopy.title">
              <strong>{{ themeCopy.title }}</strong>
              <WorkbenchThemeOptions :theme="workbenchTheme" :saving="!!choosingTheme" @select="setWorkbenchTheme"/>
            </section>
          </template>
          <template #general>
            <fieldset v-if="isDesktop" class="close-options" :aria-label="ui.workbench.关闭窗口时"><legend>{{ ui.workbench.关闭窗口时 }}</legend><label v-for="choice in [{value:'ask',label:ui.workbench.每次询问},{value:'exit',label:ui.workbench.退出},{value:'background',label:ui.workbench.后台运行}]" :key="choice.value" class="checkbox"><input type="radio" name="close-action" :value="choice.value" :checked="(closeActionDraft??state.closeAction??'ask')===choice.value" :disabled="closeActionBusy||modalBusy" @change="setCloseAction(choice.value)"/>{{ choice.label }}</label><p v-if="closeActionError" class="inline-warning" role="alert">{{ closeActionError }}</p></fieldset>
            <div v-if="state.recorder.policy" class="policy-sync">
              <strong>{{ ui.workbench.录制规则 }}</strong>
              <button class="button" type="button" :disabled="syncingRecordingPolicy||modalBusy" @click="syncRecordingPolicy">
                <LoaderCircle v-if="syncingRecordingPolicy" :size="15" class="spin"/>{{ ui.workbench.同步录制规则 }}
              </button>
            </div>
            <p v-if="recordingPolicyFeedback" :class="recordingPolicyFeedback.error?'inline-warning':'muted'" :role="recordingPolicyFeedback.error?'alert':'status'">{{ recordingPolicyFeedback.text }}</p>
            <PowerSettings v-if="isMacDesktop" :active="settingsTab==='general'"/>
          </template>
          <template #storage>
            <div class="directory-settings"><label class="field-label">{{ ui.workbench.默认导出根目录 }}<div class="path-picker"><input v-model="exportDirectory" :aria-label="ui.workbench.默认导出文件夹" :placeholder="ui.workbench.填写完整的文件夹路径" :disabled="modalBusy" @change="commitExportDirectory" @keydown.enter.prevent="commitExportDirectory"/><button v-if="isDesktop" type="button" class="button" :disabled="modalBusy" @click="browseFolder"><FolderOpen :size="16"/>{{ ui.workbench.选择 }}</button></div></label><p class="muted">{{ ui.workbench.导出目录说明 }}</p><div class="export-destinations"><span>{{ ui.workbench.完整素材 }}</span><code>{{ categoryPath(exportDirectory,'完整素材') }}</code><span>{{ ui.workbench.导出片段 }}</span><code>{{ categoryPath(exportDirectory,'导出片段') }}</code></div><div class="directory-actions"><button class="button" type="button" @click="openFolder({kind:'exports'})"><FolderOpen :size="16"/>{{ ui.workbench.打开文件目录 }}</button></div></div>
            <div v-if="state.recovery?.safeMode" class="setting-info"><span>{{ ui.workbench.安全启动前的旧录像已保留 }}</span><code>{{ state.paths?.retained }}</code><button class="button" @click="openFolder({kind:'retained'})"><FolderOpen :size="16"/>{{ ui.workbench.查看旧录像 }}</button><p class="muted">{{ ui.workbench.旧素材索引异常 }}</p></div>
            <div class="setting-info"><span>{{ ui.workbench.完整原始录像与弹幕 }}</span><code>{{ state.paths?.originals }}</code><button class="text-button" @click="openFolder({kind:'originals'})">{{ ui.workbench.打开原始素材文件夹 }}</button></div>
            <section v-if="pendingCleanup.length||cleanupBatchSize" class="cleanup-settings" :aria-label="ui.workbench.素材清理进度">
              <strong>{{ ui.workbench.素材清理进度素材清理进度 }}{{ pendingCleanup.length }}）</strong>
              <template v-if="batchCandidates.length||cleanupBatchSize">
                <p id="cleanup-batch-description" class="muted" :title="ui.workbench.清理大小说明">{{ ui.workbench.批量清理范围说明 }}
                  <span v-if="cleanupAfterPublication.size">{{ ui.workbench.批量清理跳过投稿 }}</span>
                </p>
                <button type="button" class="button primary" aria-describedby="cleanup-batch-description" :disabled="!!cleanupBatchSize||!!cleanupRequests.size" @click="cleanVisibleMaterials">
                  {{ cleanupBatchSize?ui.workbench.正在清理几条素材(cleanupBatchSize):ui.workbench.清理这几条素材(batchCandidates.length) }}
                </button>
              </template>
              <template v-for="item in pendingCleanup" :key="item.id">
                <PublicationCleanupRow v-if="item.waitingForPublication" :item="item" :busy="cleanupRequests.has(item.id)" :stages="cleanupPublicationDetails.get(item.id)"
                  @cancel="changePublicationCleanup(item.id)" @abandon="changePublicationCleanup(item.id,true)">
                  {{ date(item.created) }} · {{ format(item.duration) }}
                </PublicationCleanupRow>
                <div v-else class="cleanup-row">
                  <div>
                    <strong>{{ item.title }}</strong><small>{{ date(item.created) }} · {{ format(item.duration) }}</small>
                    <p v-if="!item.invalidReceipt" role="status">{{ cleanupLabel(item) }}</p><small v-if="item.task?.detail">{{ item.task.detail }}</small>
                    <p v-if="item.purge_error&&!item.task" class="cleanup-error">{{ item.purge_error }}</p>
                    <button v-if="item.canFinishWithoutFiles===true && !item.task" :id="'finish-cleanup-'+item.id" type="button" class="text-button"
                      :disabled="!!cleanupBatchSize||cleanupRequests.has(item.id)" :aria-expanded="finishCleanupId===item.id" @click="requestFinishCleanup(item.id)">{{ ui.workbench.仅结束任务保留文件 }}</button>
                  </div>
                  <button v-if="!item.invalidReceipt" class="button small" :disabled="!!cleanupBatchSize||!!item.task||cleanupRequests.has(item.id)" @click="retryCleanup(item)">{{ item.task?ui.workbench.清理中:ui.workbench.重试清理 }}</button>
                  <div v-if="item.canKeep&&!item.task">
                    <details><summary>{{ ui.workbench.查看保留位置 }}</summary><p v-for="entry in item.retained" :key="entry.path"><code>{{ entry.path }}</code></p></details>
                    <button type="button" class="button small" :disabled="!!cleanupBatchSize||cleanupRequests.has(item.id)" @click="retryCleanup(item,true)">{{ ui.workbench.保留文件并结束清理 }}</button>
                  </div>
                </div>
                <div v-if="finishCleanupItem?.id===item.id" role="alertdialog" :aria-label="ui.workbench.确认结束这条清理任务(item.title)"
                  :aria-describedby="'finish-cleanup-details-'+item.id" @keydown.esc.stop.prevent="cancelFinishCleanup">
                  <strong>{{ ui.workbench.确认结束这条清理任务(item.title) }}</strong>
                  <small>{{ date(item.created) }} · {{ format(item.duration) }}</small>
                  <p :id="'finish-cleanup-details-'+item.id">{{ ui.workbench.仅结束清理说明 }}</p>
                  <div class="confirm-actions">
                    <button type="button" :id="'cancel-finish-cleanup-'+item.id" class="button small" :disabled="cleanupRequests.has(item.id)" @click="cancelFinishCleanup">{{ ui.common.取消 }}</button>
                    <button type="button" class="button small" :disabled="cleanupRequests.has(item.id)" @click="confirmFinishCleanup">{{ ui.workbench.确认结束任务 }}</button>
                  </div>
                </div>
              </template>
            </section>
            <StorageCleanupPanel v-if="settingsTab==='storage'" :format-bytes="formatBytes" :cleanup-revision="storageCleanupRevision" @changed="refresh"/>
            <DeferredCleanupPanel v-if="settingsTab==='storage' && state.deferredCleanup?.count>0"
              :queue="state.deferredCleanup" :stopping="stoppingDeferred" :format-date="date" @stop="stopDeferredCleanup"/>
            <details v-if="state.retainedCleanup?.length" class="cleanup-settings">
              <summary>{{ ui.workbench.清理时的保留记录 }}</summary>
              <button class="button small" type="button" :disabled="reviewingRetained" @click="reviewRetainedFiles">
                {{ reviewingRetained?ui.storageCleanup.正在核对磁盘:ui.storageCleanup.重新检查 }}
              </button>
              <div v-for="item in state.retainedCleanup" :key="item.session">
                <strong>{{ item.title }}</strong>
                <p v-if="item.invalidReceipt" class="cleanup-error" role="status">{{ item.purge_error }}</p>
                <p v-for="entry in item.retained" :key="entry.path"><code>{{ entry.path }}</code><br v-if="entry.reason">
                  <small v-if="entry.reason">{{ entry.reason }}</small>
                </p>
              </div>
            </details>
          </template>
          <template #advanced>
            <section class="preparation-settings" :aria-label="ui.workbench.自动预处理设置">
              <div class="preparation-option">
              <label class="checkbox"><input type="checkbox" :checked="preparationEnabledDraft??preparationEnabled" :disabled="preparationSettingsBusy||modalBusy" @change="setPreparationEnabled($event.target.checked)"/>{{ ui.workbench.录制完成后自动预处理 }}<LoaderCircle v-if="preparationSettingsBusy" class="spin" :size="14"/></label>
              <p class="muted">{{ ui.workbench.预处理用途 }}</p>
              </div>
              <div class="preparation-option">
              <label class="checkbox"><input type="checkbox" :checked="livePreparationEnabledDraft??livePreparationEnabled" :disabled="!preparationEnabled||preparationSettingsBusy||modalBusy" @change="setLivePreparationEnabled($event.target.checked)"/>{{ ui.workbench.录制时自动提前处理 }}</label>
              <p class="muted">{{ ui.workbench.录制预处理说明 }}</p>
              <p v-if="!preparationEnabled" class="muted">{{ ui.workbench.请先开启录制完成后的自动预处理 }}</p>
              </div>
              <div v-if="preparationEnabled&&livePreparationEnabled" class="preparation-option">
                <label class="checkbox"><input type="checkbox" :checked="liveFullDraft??state.preparation?.liveFullWhenEmpty===true" :disabled="preparationSettingsBusy||modalBusy" @change="updatePreparationSettings({liveFullWhenEmpty:$event.target.checked})"/>{{ ui.workbench.未选片段时也提前处理整场 }}</label>
                <p class="muted">{{ ui.workbench.录制整场说明 }}</p>
              </div>
              <div v-if="state.preparation?.cache" class="cache-settings">
                <p>{{ ui.workbench.预处理缓存 }}{{ formatBytes(state.preparation.cache.usedBytes,1000) }}<span v-if="state.preparation.cache.reservedBytes"> {{ ui.workbench.正在使用 }} {{ formatBytes(state.preparation.cache.reservedBytes,1000) }}</span></p>
                <label class="checkbox"><input type="checkbox" :checked="state.preparation.cache.warningEnabled" :disabled="preparationSettingsBusy" @change="updatePreparationSettings({cacheWarningEnabled:$event.target.checked})"/>{{ ui.cacheWarning.开关 }}</label>
                <label>{{ ui.cacheWarning.阈值 }}<input type="number" min="1" :max="maxCacheWarningInputGB" step="1" :value="cacheWarningGBDraft??cacheWarningDisplayGB" @input="cacheWarningGBDraft=$event.target.value" :disabled="preparationSettingsBusy||!state.preparation.cache.warningEnabled" @change="saveCacheWarningGB($event.target)"/></label>
                <p class="muted">{{ ui.cacheWarning.设置说明 }}</p>
                <div class="cache-path"><code>{{ state.preparation.cache.path }}</code></div>
                <p v-if="state.preparation.cache.availableBytes!==undefined" class="muted">{{ ui.workbench.该位置可用 }} {{ formatBytes(state.preparation.cache.availableBytes,1000) }}{{ ui.workbench.另预留 }} {{ formatBytes(state.preparation.cache.minFreeBytes,1000) }} {{ ui.workbench.供录制使用 }}</p>
                <button type="button" class="button" :disabled="preparationSettingsBusy" @click="clearPreparationCache">{{ ui.workbench.清理可重建缓存 }}</button><p class="muted">{{ ui.workbench.清理缓存影响 }}</p>
              </div>
              <p v-if="preparationSettingsError" class="inline-warning" role="alert">{{ preparationSettingsError }}</p>
            </section>
            <div class="setting-info"><span>{{ ui.workbench.运行日志北京时间每天一份TXT }}</span><code>{{ state.paths?.logs }}</code><button class="button" @click="openFolder({kind:'logs'})"><FolderOpen :size="16"/>{{ ui.workbench.点击查看日志文件 }}</button><p class="muted">{{ ui.workbench.日志保留说明 }}</p><p v-if="state.diagnostics?.error" class="inline-warning">{{ ui.workbench.日志暂时无法保存 }}{{ state.diagnostics.error }}</p></div>
            <section class="danmaku-style-entry cookie-management-entry"><strong>{{ ui.common.Cookie管理 }}</strong><button class="button open-cookie-management" :disabled="modalBusy" @click="cookieSettingsPlatform='';modal='cookie-management'">{{ ui.workbench.管理Cookie }}</button></section>
          </template>
          <template #version>
            <UpdateSettings :state="state.updates" @changed="state.updates=$event"/>
            <section class="settings-group-static about-settings" aria-labelledby="settings-about-title">
              <h3 id="settings-about-title" tabindex="-1">{{ ui.workbench.设置关于 }}</h3>
              <div class="about-credit"><p>{{ ui.workbench.软件作者瞌睡小菜包 }}</p><p>{{ ui.workbench.技术支持藤椒麦旋风 }}</p><p>{{ ui.workbench.菜包宇宙 }}<a href="https://www.caibao.media/" @click.prevent="openStudioPage">www.caibao.media</a></p><p><a :href="authorPage" @click.prevent="openAuthorPage">{{ ui.workbench.联系我们 }}</a></p></div>
            </section>
          </template>
      </SettingsLayout>
      <template v-else-if="modal==='retry-save'"><h2><FolderOpen :size="23"/>{{ ui.workbench.更换保存位置 }}</h2><p class="export-target">{{ retrySaveTarget?.description }}</p><p>{{ ui.workbench.重试保存说明 }}</p><form @submit.prevent="retryJobSave(retrySaveJob,true)"><label class="field-label">{{ ui.workbench.本次保存根目录 }}<div class="path-picker"><input v-model="retrySaveDirectory" class="retry-save-directory" :aria-label="ui.workbench.重试保存文件夹" :placeholder="ui.workbench.填写完整的文件夹路径" :disabled="modalBusy" required/><button v-if="isDesktop" type="button" class="button" :disabled="modalBusy" @click="browseRetryFolder"><FolderOpen :size="16"/>{{ ui.workbench.选择 }}</button></div></label><div class="export-destinations"><span>{{ ui.workbench.保存到 }}{{ retrySaveCategory }}」</span><code>{{ categoryPath(retrySaveDirectory,retrySaveCategory) }}</code></div><p class="muted">{{ ui.workbench.单次保存位置说明 }}</p><p v-if="retrySaveError" class="inline-warning" role="alert">{{ retrySaveError }}</p><p v-else-if="retrySaveBlock" class="inline-warning">{{ retrySaveBlock }}</p><div class="confirm-actions"><button type="button" class="button" :disabled="modalBusy" @click="closeModal">{{ ui.common.取消 }}</button><button class="button primary" :disabled="modalBusy||!!retrySaveBlock||!retrySaveDirectory.trim()"><LoaderCircle v-if="modalBusy" class="spin" :size="16"/>{{ ui.workbench.保存到此位置 }}</button></div></form></template>
      <template v-else><h2><Download :size="23"/>{{ modalTitle }}</h2><p class="export-target">{{ exportTarget?.title }}</p><p v-if="exportScope==='full'">{{ ui.workbench.整场导出摘要(format(exportDuration), versionDescription) }}</p><p v-else>{{ ui.workbench.选段导出摘要(exportRanges.length, formatClipDuration(exportDuration), versionDescription) }}</p><label class="field-label">{{ ui.workbench.本次导出根目录 }}<div class="path-picker"><input v-model="exportDirectory" :aria-label="ui.workbench.本次导出文件夹" :placeholder="ui.workbench.填写完整的文件夹路径"/><button v-if="isDesktop" class="button" :disabled="modalBusy" @click="browseFolder"><FolderOpen :size="16"/>{{ ui.workbench.选择 }}</button></div></label><div class="export-destinations"><span>{{ ui.workbench.本次保存到 }}{{ exportCategory }}」</span><code>{{ categoryPath(exportDirectory,exportCategory) }}</code></div><fieldset class="export-versions"><legend>{{ ui.workbench.导出版本 }}</legend>
          <label class="export-mode" :class="{chosen:exportMode==='clean'}"><input v-model="exportMode" type="radio" name="export-mode" value="clean"/><span><strong>{{ ui.workbench.纯净版本 }}</strong><small>{{ ui.workbench.无弹幕的MP4 }}</small></span></label>
          <label class="export-mode" :class="{chosen:exportMode==='danmaku'}"><input v-model="exportMode" type="radio" name="export-mode" value="danmaku"/><span><strong>{{ ui.workbench.弹幕版本 }}</strong><small>{{ ui.workbench.叠加弹幕的MP4 }}</small></span></label>
          <label class="export-mode" :class="{chosen:exportMode==='dual'}"><input v-model="exportMode" type="radio" name="export-mode" value="dual"/><span><strong>{{ ui.workbench.纯净弹幕双文件版本 }}</strong><small>{{ ui.workbench.分别生成两份MP4 }}</small></span></label>
        </fieldset><label class="checkbox"><input v-model="exportGifts" type="checkbox" :disabled="exportMode==='clean'"/>{{ ui.workbench.本次弹幕版展示礼物 }}</label><label class="checkbox"><input v-model="exportSC" type="checkbox" :disabled="exportMode==='clean'"/>本次弹幕版展示醒目留言</label><p class="muted">{{ ui.workbench.导出礼物筛选说明 }}</p><p v-if="!exportBlock&&exportMode!=='clean'&&(exportScope==='full'||exportExcluded>0)" class="muted"><template v-if="exportScope==='full'">{{ ui.workbench.弹幕版沿用这份素材的弹幕排除设置 }}</template><template v-else>{{ ui.workbench.已排除的 }} {{ exportExcluded }} {{ ui.workbench.条弹幕不会进入弹幕版 }}</template></p><p v-if="exportBlock" class="inline-warning" role="alert">{{ exportBlock }}</p><button class="button primary wide" :disabled="modalBusy||saving||!!exportBlock" @click="exportClip"><LoaderCircle v-if="modalBusy" class="spin" :size="16"/>{{ ui.workbench.开始导出 }}</button></template>
    </section></div>
  </div>
</template>
