import { claimNewYearGreeting } from './new-year-2027.js'; // REMOVE_AFTER_2027_01_10
import { isWorkbenchTheme, WORKBENCH_THEME_SETTING } from '../shared/workbench-theme.js';
import { json, body } from './http-response.js';
import {giftCatalog,giftImage,importGiftImage,saveAppearance,savedAppearance} from './gift-appearance.js';
import { writableDirectory, openDirectory, openExistingDirectory } from './directories.js';
import { reviewStorageCleanup, reconcileTemporaryReceipts } from './storage-cleanup.js';
import { chatRate, validateChatRate, CHAT_RATE_SETTING } from './chat-rules.js';
import { giftSettingsKey } from './gift-export.js';
import { GIFT_SETTING, validateGiftStyle, savedGiftStyle } from '../shared/gifts.js';
import { savedDanmakuStyle, validateDanmakuStyle, DANMAKU_STYLE_SETTING } from '../shared/danmaku-style.js';
import { savedRecordingStyle, validateRecordingStyle, RECORDING_STYLE_SETTING } from '../shared/recording-style.js';
import { HIGHLIGHT_SETTING, savedHighlightStyle, validateHighlightStyle } from '../shared/highlight-style.js';
import { validateTimestampStyle, TIMESTAMP_STYLE_SETTING, validateTimestampPosition, TIMESTAMP_POSITION_SETTING } from '../shared/timestamp-style.js';

// A matched route returns true after sending its response. Unmatched requests
// continue through the existing authenticated request pipeline.
export async function handleSettingsRoutes({req,res,p,url},{store,media,stylePreview,settingsSnapshot,validateCloseAction,recorder,preparation}) {
  if(p==='/api/gift-appearance'){
    if(req.method==='GET'){
      if(url.searchParams.get('refresh')==='1'&&!await store.giftIcons.refresh())return json(res,null);
      return json(res,giftCatalog(store,url.searchParams.get('preview')==='1'));
    }
    if(req.method==='POST'){
      const value=await body(req),style=savedGiftStyle(store);
      const before=giftSettingsKey(style,savedAppearance(store));
      const result=saveAppearance(store,value);
      if(before!==giftSettingsKey(style,result))await preparation.invalidateTargets();
      return json(res,result);
    }
  }
  if(p==='/api/gift-images'&&req.method==='POST')return json(res,await importGiftImage(store,await body(req)));
  const image=/^\/api\/gift-images\/([a-f0-9]{64})\.png$/.exec(p);
  if(image&&req.method==='GET'){
    const png=giftImage(store,image[1]);
    if(!png)return json(res,{error:'图片不可用。'},404);
    res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'private, max-age=86400, immutable'});
    res.end(png);return true;
  }
  if(p==='/api/danmaku-style/preview'&&req.method==='POST'){
    const input=await body(req),controller=new AbortController();res.once('close',()=>controller.abort());
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(input.motion===true?30000:15000)]);
    const result=await stylePreview.render(input,signal);
    if(!result){if(res.destroyed)return true;throw new Error('样式预览超时，请重试。');}
    const {bytes,samples,contentType}=result;
    res.writeHead(200,{'Content-Type':contentType,'Cache-Control':'no-store','Content-Length':bytes.length,'X-Danmaku-Preview-Count':samples});res.end(bytes);return true;
  }
  // REMOVE_AFTER_2027_01_10: temporary first-open claim, never run for background snapshots.
  if(p==='/api/workbench-theme/new-year-2027'&&req.method==='POST'){
    await body(req);
    return json(res,claimNewYearGreeting(store));
  }
  if(p==='/api/preview-height'&&req.method==='POST'){
    const {height}=await body(req)??{};
    if(height!==null&&(!Number.isInteger(height)||height<150||height>16384))return json(res,{error:'预览高度无效。'},400);
    store.setting('preview-height',height);
    return json(res,{height});
  }
  if(p==='/api/workbench-theme'&&req.method==='POST'){
    const {theme}=await body(req)??{};
    if(!isWorkbenchTheme(theme))return json(res,{error:'请选择有效的色彩主题。'},400);
    store.setting(WORKBENCH_THEME_SETTING,theme);
    return json(res,{theme});
  }
  if(p==='/api/settings'&&req.method==='POST'){
    const input=await body(req);
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['exportDirectory','closeAction','danmakuPerSecond','danmakuStyle','highlightStyle','danmakuFont','previewTimestamp','previewTimestampStyle','previewTimestampPosition','recordingStyle','giftStyle'].includes(key)))throw new Error('不支持的设置项。');
    const giftStyle='giftStyle' in input?validateGiftStyle(input.giftStyle):null;
    const highlightStyle='highlightStyle' in input?validateHighlightStyle(input.highlightStyle):null;
    if('closeAction' in input)validateCloseAction(input.closeAction);
    if('previewTimestamp' in input&&typeof input.previewTimestamp!=='boolean')throw new Error('请选择是否显示预览时间戳。');
    const timestampStyle='previewTimestampStyle' in input?validateTimestampStyle(input.previewTimestampStyle):undefined;
    const timestampPosition='previewTimestampPosition' in input?validateTimestampPosition(input.previewTimestampPosition):undefined;
    if('danmakuPerSecond' in input)validateChatRate(input.danmakuPerSecond);
    const style='danmakuStyle' in input?validateDanmakuStyle(input.danmakuStyle):null;
    const recordingStyle='recordingStyle' in input?validateRecordingStyle(input.recordingStyle):null;
    if(media.fonts.changing)throw new Error('正在保存字体，请稍后重试。');
    media.fonts.changing=true;
    try{
      const font='danmakuFont' in input?await media.fonts.selection(input.danmakuFont):undefined;
      const directory='exportDirectory' in input?await writableDirectory(input.exportDirectory):undefined;
      const changed=(giftStyle&&giftSettingsKey(giftStyle)!==giftSettingsKey(savedGiftStyle(store)))||
        (style&&JSON.stringify(style)!==JSON.stringify(savedDanmakuStyle(store)))||
        (highlightStyle&&JSON.stringify(highlightStyle)!==JSON.stringify(savedHighlightStyle(store)))||
        (recordingStyle&&JSON.stringify(recordingStyle)!==JSON.stringify(savedRecordingStyle(store)))||
        (font!==undefined&&(font?.id||null)!==(media.fonts.snapshot()?.id||null))||
        ('danmakuPerSecond' in input&&input.danmakuPerSecond!==chatRate(store));
      store.transaction(()=>{
        if(directory!==undefined)store.setting('export-directory',directory);
        if('closeAction' in input)store.setting('window-close-action',input.closeAction);
        if('previewTimestamp' in input)store.setting('preview-timestamp',input.previewTimestamp);
        if(timestampStyle!==undefined)store.setting(TIMESTAMP_STYLE_SETTING,timestampStyle);
        if(timestampPosition!==undefined)store.setting(TIMESTAMP_POSITION_SETTING,timestampPosition);
        if('danmakuPerSecond' in input)store.setting(CHAT_RATE_SETTING,input.danmakuPerSecond);
        if(style)store.setting(DANMAKU_STYLE_SETTING,style);
        if(highlightStyle)store.setting(HIGHLIGHT_SETTING,highlightStyle);
        if(recordingStyle)store.setting(RECORDING_STYLE_SETTING,recordingStyle);
        if(giftStyle)store.setting(GIFT_SETTING,giftStyle);
        if(font!==undefined)store.setting('danmaku-font',font);
      });
      if('danmakuPerSecond' in input)for(const platform of recorder.platforms.values())platform.setChatRateLimit?.(input.danmakuPerSecond);
      if(changed)await preparation.invalidateTargets();
      return json(res,{ok:true,...settingsSnapshot()});
    }finally{media.fonts.changing=false;}
  }
  const cleanupSnapshot=()=>reviewStorageCleanup(store,media.temporaryWorkspaces,{usageIfRetained:url.searchParams.get('usage')==='if-retained'});
  if(p==='/api/storage/cleanup'&&req.method==='GET')return json(res,await cleanupSnapshot());
  if(p==='/api/storage/cleanup/review'&&req.method==='POST'){
    await reconcileTemporaryReceipts(store,media.temporaryWorkspaces);
    return json(res,await cleanupSnapshot());
  }
  if(p==='/api/storage/cleanup/retry'&&req.method==='POST'){
    await media.cleanupStaleTemporary();
    await reconcileTemporaryReceipts(store,media.temporaryWorkspaces);
    return json(res,await cleanupSnapshot());
  }
  if(p==='/api/storage/cleanup/remove'&&req.method==='POST'){
    const temporary=media.temporaryWorkspaces,result=await temporary.removeReviewed(await body(req,4096));
    await reconcileTemporaryReceipts(store,temporary);
    return json(res,result);
  }
  if(p==='/api/storage/cleanup/open'&&req.method==='POST'){
    const {directory}=await body(req,4096);
    return json(res,{path:await openExistingDirectory(media.temporaryWorkspaces.directoryForReview(directory))});
  }
  if(p==='/api/folders/open'&&req.method==='POST')return json(res,{path:await openDirectory(store,await body(req))});
  return false;
}
