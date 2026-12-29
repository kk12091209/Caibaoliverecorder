import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { snapshotGifts } from './gift-export.js';
import { sourceExportPlan, availableSegments } from './export-plan.js';
import { validateRanges } from './store.js';
import { directories, writableDirectory } from './directories.js';
import { clipFile } from './output-names.js';
import { presentationSegments } from './render-plan.js';
import { savedDanmakuStyle } from '../shared/danmaku-style.js';
import { savedRecordingStyle } from '../shared/recording-style.js';
import { chatRate } from './chat-rules.js';
import { freezeLinkmicEvents } from './export-linkmic-snapshot.js';
import { hasLinkmicOverlay } from '../shared/linkmic-labels.js';
import { savedAppearance } from './gift-appearance.js';
import { prepareSuperChats } from './super-chat-history.js';
import { savedGiftStyle } from '../shared/gifts.js';
import { savedHighlightStyle } from '../shared/highlight-style.js';

function checkExportRevision(expected,current){
  if(expected===undefined)return; // Automatic exports and older clients have no confirmation snapshot.
  if(!Number.isSafeInteger(expected)||expected<0)throw new Error('剪辑版本无效。');
  if(expected!==current)throw Object.assign(new Error('剪辑已更改，请核对最新内容后重新导出。'),{status:409});
}

export async function enqueueInternal(media, id, input, {autoPost,overlapUpload=false} = {}) {
  media.assertSessionAvailable(id);
  const session=media.store.session(id); if(!session) throw new Error('找不到录像。');
  const appearance=savedAppearance(media.store);
  const scope=input.scope??'clips';if(!['clips','full'].includes(scope))throw new Error('请选择有效的导出范围。');
  await media.store.indexRecordingSeams?.(id);
  const sources=media.store.sources(id);if(scope==='full')media.assertFullReady(session,sources);
  const edit=media.store.edit(id);
  const expectedRevision=input.mode==='clean'?undefined:input.expectedRevision;
  checkExportRevision(expectedRevision,edit.revision);
  const requested=scope==='full'?[{start:0,end:session.duration}]:input.ranges??edit.ranges;
  if(!Array.isArray(requested)||requested.some(r=>!r||typeof r!=='object'))throw new Error('请选择有效的导出选段。');
  const ranges=validateRanges(requested.filter(r=>r.selected!==false),session.duration);
  if(['includeDanmaku','burn','danmakuFps'].some(key=>key in input))throw new Error('不支持的导出选项，请使用纯净版、弹幕版或双文件模式。');
  const mode=input.mode??'dual';if(!['clean','danmaku','dual'].includes(mode))throw new Error('请选择纯净版、弹幕版或双文件版本。');
  if('giftsEnabled' in input&&typeof input.giftsEnabled!=='boolean')throw new Error('请选择是否在弹幕版显示礼物。');
  if('superChatEnabled' in input&&typeof input.superChatEnabled!=='boolean')throw new Error('请选择是否显示醒目留言。');
  const giftStyle=savedGiftStyle(media.store),giftsEnabled=mode!=='clean'&&(input.giftsEnabled??giftStyle.export);
  const superChatEnabled=mode!=='clean'&&(input.superChatEnabled??giftStyle.scExport);
  if (superChatEnabled) await prepareSuperChats(media.store,id);
  await media.store.linkmic?.ensure(id);
  // Reserve the entire selection before publishing any task. A failed batch
  // must not leave an invisible subset exporting in the background.
  const batchId=randomUUID(),jobs=(scope==='full'?[ranges]:ranges.map(range=>[range])).map((part,index)=>({id:randomUUID(),session:id,ranges:part,excluded:[...edit.excluded],highlighted:[...(edit.highlighted||[])],highlightStyle:savedHighlightStyle(media.store),messageEdits:edit.messageEdits||{},...(mode!=='clean'&&edit.customMessages?.length?{customMessages:edit.customMessages}:{}),filterLottery:edit.filterLottery!==false,revision:edit.revision,font:media.fonts.selected(),danmakuStyle:savedDanmakuStyle(media.store),danmakuPerSecond:chatRate(media.store),mode,scope,batchId,clipIndex:index+1,clipCount:scope==='full'?1:ranges.length}));
  for(const job of jobs) {
    if(autoPost)job.autoPost=autoPost;
    if(job.highlighted?.length||job.customMessages?.length||Object.keys(job.messageEdits).length)job.localCommentPlacement=1;
    // Saved wall-clock positions in an overlapping tail can select pictures
    // from the next file. Freeze each clip's overlays on those pictures.
    const segments=job.ranges.flatMap(range=>availableSegments(sources,range));
    const pictures=presentationSegments(segments);
    const eventsFor=(read)=>job.scope==='full'
      ? (read(0,session.duration)||[]).filter(event=>event.time<session.duration&&event.end>0)
      : pictures.flatMap(({source,from,to})=>(read(from,to)||[])
        .filter(event=>event.source===source.id&&event.time<to&&event.end>from)).sort((a,b)=>a.time-b.time);
    freezeLinkmicEvents(job,eventsFor((from,to)=>media.store.linkmic?.events(id,from,to))
      .filter(hasLinkmicOverlay));
    job.recordingStyle=savedRecordingStyle(media.store);
    const readCameras=(from,to)=>media.store.linkmic?.cameraEvents?.(id,from,to);
    job.cameraEvents=eventsFor(readCameras);
    if(giftsEnabled||superChatEnabled)await snapshotGifts(media.store,job,sources,segments,
      {...giftStyle,export:giftsEnabled,scExport:superChatEnabled},appearance);
  }
  try {
    const handoff=media.preparation?.yieldForExport?await media.preparation.yieldForExport(id,jobs):await media.preparation?.yieldForForeground();
    if(handoff)for(const job of jobs)media.preparationHandoffs.set(job.id,handoff);
    const outputRoot=await writableDirectory(input.exportDirectory??directories(media.store).exports);
    for(const job of jobs){
      job.outputRoot=outputRoot;
      media.assertSessionAvailable(id);
      job.output=await media.reserveOutput(job,session,sources);
      Object.assign(job.output,{namingVersion:2,sidecars:false});
      if(mode!=='clean')job.output.danmakuFile=clipFile(job.output.file,'danmaku');
    }
    // Only an explicitly authorized automatic pair may expose a finished
    // P2 before P1. Both rows and snapshots are inserted in one transaction.
    // Retain the normal dual route when a clean remux is not possible.
    if(overlapUpload&&autoPost===id&&scope==='full'&&mode==='dual'&&session.duration>=60&&!handoff){
      const main=jobs[0];
      const plan=await sourceExportPlan(media,main,sources);
      if(plan.canCopyOriginal){
        const clean={...main,id:randomUUID(),mode:'clean',pairedDanmakuId:main.id,output:{...main.output}};
        delete clean.output.danmakuFile;
        delete clean.output.reservation; // Owned by the main job through the second save.
        for(const key of ['gifts','giftStyle','giftLayoutVersion','giftIcons','giftCameras'])delete clean[key];
        main.mode='danmaku';
        main.pairedCleanId=clean.id;
        jobs.unshift(clean);
      }
    }
    media.assertSessionAvailable(id);
    if(!media.store.session(id))throw new Error('素材不存在，无法导出。');
    const created=new Date().toISOString();
    media.store.transaction(()=>{
      // Art preparation and output reservations can yield to another edit.
      // Reject the entire batch before the first insert, releasing reservations below.
      if(expectedRevision!==undefined)checkExportRevision(expectedRevision,media.store.get('SELECT revision FROM edits WHERE session=?',id)?.revision??0);
      for(const job of jobs)media.store.run('INSERT INTO jobs(id,session,created,status,data,file,mode) VALUES(?,?,?,?,?,?,?)',job.id,id,created,'queued',JSON.stringify(job),job.mode==='danmaku'?clipFile(job.output.file,'danmaku'):job.output.file,job.mode);
    });
    void media.work();
    return jobs.at(-1).pairedCleanId?jobs.at(-1):jobs.length===1?jobs[0]:{jobs};
  }catch(error){
    for(const job of jobs){
      const handoff=media.preparationHandoffs?.get(job.id);media.preparationHandoffs?.delete(job.id);await handoff?.release(job.id);
      if(job.output?.reservation)await fs.rmdir(job.output.reservation).catch(()=>{});
      else if(job.scope==='clips'&&job.output?.dir)await fs.rmdir(job.output.dir).catch(()=>{});
    }
    throw error;
  }
}
