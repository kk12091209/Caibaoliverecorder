// Diagnostics are deliberately aggregate. Never log filenames, chat content,
// source URLs, custom artwork, account details or unfiltered error strings.
import {cacheMissReason,cacheNotes} from './export-cache-audit.js';
import {platformLabel} from '../shared/platforms.js';
import {cacheMissLabel} from '../shared/ui-copy.js';
const millis=n=>Math.max(0,Math.round(n||0));
const seconds=n=>Math.round((n||0)*1000)/1000;
const encoderNames=new Set(['h264_videotoolbox','h264_nvenc','h264_qsv','h264_amf','libx264']);

export function recordPreparationFallback(operation,error,started) {
  if(!operation)return;
  const reason=error.code==='PREP_INCOMPATIBLE'?'分片兼容校验未通过':
    error.code==='EXPORT_OVERLAY_EXPRESSION'?'叠加图层过多':
    error.code==='CAMERA_LAYOUT_COMPLEX'?'摄像头布局过多':
    error.hardwareEncoderFailure?'硬件编码失败':'分块处理失败';
  operation.incompatibleBlocks=error.code==='PREP_INCOMPATIBLE';
  operation.blockFallback={reason,phase:operation.renderPhase||'准备',elapsedMs:millis(performance.now()-started),
    renders:operation.stages?.render?.count||0};
}

// Only report bounded numeric ranges and labels from the compatibility check.
// The complete probe result and the original exception stay out of diagnostics.
function recoveryDetails(job,op,clean){
  const data={},notes=[];
  if(op.output&&['重编码','直接封装'].includes(clean)){
    data.cleanReusedSeconds=clean==='直接封装'?seconds(op.duration):0;
    data.cleanRenderedSeconds=clean==='重编码'?seconds(op.duration):0;
  }
  if(clean==='重编码'){
    data.cleanReason=op.cleanWindowMiss?'局部拼接校验未通过':job.streamCopyFallback?'原片复制或校验失败':op.copyRestriction||'未满足直接封装条件';
    notes.push('纯净版重编码原因 '+data.cleanReason);
  }
  if(op.cleanWindows&&clean==='局部重编码'){
    data.cleanReusedSeconds=seconds(op.cleanWindows.copied);
    data.cleanRenderedSeconds=seconds(op.cleanWindows.rendered);
    notes.push('纯净版直封 '+data.cleanReusedSeconds+' 秒，局部补画 '+data.cleanRenderedSeconds+' 秒');
  }
  if(op.headerChanges){
    data.headerChanges=op.headerChanges;
    notes.push('索引时观察到编码头变化 '+data.headerChanges+' 次');
  }
  if(op.cleanWindowMiss){
    data.cleanWindowMiss=true;notes.push('局部复用未通过校验，改用完整纯净版');
  }
  if(op.output&&op.hasAudio!==false&&!job.audioStreamCopy){
    data.audioReason=job.audioCopyFallback||job.audioStreamCopyFallback?'音轨时间或封装校验未通过':
      op.audioRestriction||'需要统一音频时间轴';
    notes.push('音频处理原因 '+data.audioReason);
  }
  if(op.cacheAudit){
    const audit=cacheNotes(op.cacheAudit);
    data.cacheAudit=audit.stats;
    notes.push(...audit.notes);
  }
  if(op.cacheWaits){
    data.cacheWaits=op.cacheWaits;
    data.cacheWaitMs=millis(op.cacheWaitMs);
    notes.push('核验让位 '+data.cacheWaits+' 次，等待 '+data.cacheWaitMs+' ms');
  }
  if(op.foregroundBlocks){
    data.foregroundBlocks=op.foregroundBlocks;
    data.cachedInputSeconds=seconds(op.cachedInputSeconds);
    notes.push('首轮分片 '+data.foregroundBlocks+' 块，整块缓存候选 '+data.cachedInputSeconds+' 秒');
  }
  if(op.conflicts){
    const {count,samples}=op.conflicts;
    data.conflicts={count,samples,seconds:seconds(op.conflicts.seconds)};
    const examples=samples.map(x=>'第 '+x.block+' 块 '+seconds(x.from)+'–'+seconds(x.to)+' 秒（'+x.origin+'，'+x.fields.join('、')+'）');
    notes.push('分片差异 '+count+' 块，共 '+data.conflicts.seconds+' 秒，'+examples.join('，'));
  }
  if(op.blockFallback){
    const {reason,phase,elapsedMs,renders}=data.blockFallback=op.blockFallback;
    notes.push('回退前 '+phase+'，'+reason+'，已用 '+elapsedMs+' ms，已渲染 '+renders+' 次');
  }else if(job.requireRegularExport&&op.route==='regular-v1')notes.push('沿用上次的常规导出');
  return {data,notes};
}

export function exportMetrics(job,operation,now=performance.now()) {
  const {stages}=operation;
  const elapsedMs=millis(now-operation.started);
  const span=seconds(operation.duration);
  const encoded=operation.output;
  const reuse=seconds(encoded?.reused);
  const total=job.mode==='clean'?0:seconds(reuse+seconds(encoded?.rendered));
  const clean=job.mode==='danmaku'?'无':job.cleanStreamCopy?'直接封装':encoded&&operation.cleanWindows?'局部重编码':encoded?'重编码':'未完成';
  const audio=job.audioStreamCopy?'直接复用':operation.hasAudio===false?'无':encoded?'处理音轨':'未完成';
  const direct=job.mode==='clean'&&job.cleanStreamCopy;
  // A later full encoder retry replaces every assisted picture.
  const assisted=operation.assistedBlocks&&operation.route==='prepared-v9'&&!job.preparationFallback;
  const encoder=direct?'copy':encoderNames.has(job.encoder)?job.encoder:'unknown';
  const rate=elapsedMs&&span&&!operation.failed?Math.round(span*100000/elapsedMs)/100:null;
  const status=operation.yielded?'让位':operation.controller.signal.aborted?'中止':operation.failed?'失败':'完成';
  const work=Object.values(stages);
  const waiting=work.reduce((sum,x)=>sum+millis(x.waitMs),0);
  const recovery=recoveryDetails(job,operation,clean);
  if(['bilibili','douyin','xiaohongshu'].includes(operation.platform)){
    recovery.data.platform=operation.platform;
    recovery.notes.unshift('平台 '+platformLabel(operation.platform));
  }
  if(!reuse&&total>0&&status==='完成'){
    const reason=cacheMissReason(job,operation);
    if(cacheMissLabel(reason)){
      recovery.data.cacheMiss=reason;
      recovery.notes.push('未复用原因 '+cacheMissLabel(reason));
    }
  }
  const parts=['导出 '+job.id,status,job.autoPost?'自动':'手动',operation.route||'准备中',encoder,
    '时长 '+span+' 秒','用时 '+elapsedMs+' ms',rate?'速度 '+rate+' 倍':'',
    '纯净版 '+clean,'音频 '+audio,'礼物和留言 '+(job.gifts?.length||0)+' 条',
    encoded&&job.mode!=='clean'?'弹幕缓存复用 '+reuse+' 秒，待绘制 '+seconds(encoded.rendered)+' 秒':'',
    '渲染 '+(stages.render?.count||0)+' 次','并发峰值 '+(operation.peak||0),
    ...recovery.notes,
    operation.reducedParallelism?'已停止新增额外并发任务':'',
    assisted?'CPU 协同编码 '+operation.assistedBlocks+' 段，共 '+seconds(operation.assistedSeconds)+' 秒':'',
    operation.assistFallback?'已让硬件接回协同片段':'',
    operation.iconRendererCalls?'图标辅助绘制调用 '+operation.iconRendererCalls+' 次':'',
    operation.delayedTimers?'媒体超时计时器延迟后复查 '+operation.delayedTimers+' 次':'',
    operation.combinedMux?'双版本共用一次原片读取':'',operation.combinedFallback?'双版本分开封装':'',
    operation.parallelClean?'同步封装纯净版':'',operation.parallelAudio?'同步提取音轨':'',operation.parallelMux?'提前合并弹幕版':'',
    operation.prefixRestarted?'重启提前封装':'',
    operation.remuxedBlocks?'分片无损重封装 '+operation.remuxedBlocks+' 块，'+seconds(operation.remuxedSeconds)+' 秒':'',
    operation.compatibilityRepairs?'编码不兼容分片已修复 '+operation.compatibilityRepairs+' 块，补画 '+seconds(operation.repairSeconds)+' 秒':'',
    operation.patchCount?'弹幕局部修补 '+operation.patchCount+' 块，重画 '+seconds(operation.patchSeconds)+' 秒':'',
    operation.frontIndexBytes?'预留 MP4 索引 '+operation.frontIndexBytes+' 字节':'',
    operation.indexFallback?'MP4 索引回退':'',
    operation.frameRepairSeconds?'硬编少 '+operation.shortFrames+' 帧，局部重画并核验 '+seconds(operation.frameRepairSeconds)+' 秒':'',
    operation.splits?'局部分段 '+operation.splits+' 次':'',job.resumedExportSteps?'断点复用 '+job.resumedExportSteps+' 步':'',
    job.encoderFallback?'硬编回退':'',job.streamCopyFallback?'原片复制回退':'',job.preparationFallback?'分块回退':'',
    '累计排队 '+waiting+' ms','各任务累计耗时（可并行） '+[
      ['probe','探测'],['cacheCheck','旧缓存核验'],['media','媒体'],['clean','纯净版编码'],['render','渲染'],['copy','复制'],['audio','音频'],['mux','封装'],['save','保存']
    ].filter(([key])=>stages[key]).map(([key,title])=>title+' '+millis(stages[key].workMs)+' ms').join('，')];
  const comparable=operation.speedClass&&!operation.frameRepairAttempt&&!operation.failed&&!job.preparationFallback&&!job.streamCopyFallback&&
    !job.encoderFallback&&!operation.cleanWindowMiss&&!job.resumedExportSteps;
  const metrics={...recovery.data,...(comparable?{speedClass:operation.speedClass}:{}),elapsedMs,stages,route:operation.route,durationSeconds:span,speed:rate,peakWorkers:operation.peak||0,
    splits:operation.splits||0,encoder,clean,audio,
    ...(operation.frameRepairSeconds?{shortFrames:operation.shortFrames,frameRepairSeconds:seconds(operation.frameRepairSeconds)}:{}),
    ...(operation.reducedParallelism?{reducedParallelism:true}:{}),
    ...(assisted?{assistedBlocks:operation.assistedBlocks,assistedSeconds:seconds(operation.assistedSeconds)}:{}),
    ...(operation.assistFallback?{assistFallback:operation.assistFallback}:{}),
    ...(operation.iconRendererCalls?{iconRendererCalls:operation.iconRendererCalls}:{}),
    ...(operation.delayedTimers?{delayedTimers:operation.delayedTimers}:{}),
    ...(operation.combinedMux?{combinedMux:true}:{}),...(operation.combinedFallback?{combinedFallback:true}:{}),
    ...(operation.parallelClean?{parallelClean:true}:{}),...(operation.parallelAudio?{parallelAudio:true}:{}),...(operation.parallelMux?{parallelMux:true}:{}),
    ...(operation.prefixRestarted?{prefixRestarted:true}:{}),
    ...(operation.remuxedBlocks?{remuxedBlocks:operation.remuxedBlocks,remuxedSeconds:seconds(operation.remuxedSeconds)}:{}),
    ...(operation.compatibilityRepairs?{compatibilityRepairs:operation.compatibilityRepairs,repairSeconds:seconds(operation.repairSeconds)}:{}),
    ...(operation.patchCount?{patchCount:operation.patchCount,patchSeconds:seconds(operation.patchSeconds)}:{}),
    ...(operation.frontIndexBytes?{frontIndexBytes:operation.frontIndexBytes}:{}),
    ...(operation.indexFallback?{indexFallback:true}:{}),reusedVideoSeconds:reuse,cacheRatio:total?reuse/total:null};
  return {metrics,summary:parts.filter(Boolean).join('；')};
}
