// Diagnostics are deliberately aggregate. Never log filenames, chat content,
// source URLs, custom artwork, account details or unfiltered error strings.
const millis=n=>Math.max(0,Math.round(n||0));
const seconds=n=>Math.round((n||0)*1000)/1000;
const encoderNames=new Set(['h264_videotoolbox','h264_nvenc','h264_qsv','h264_amf','libx264']);

export function exportMetrics(job,operation,now=performance.now()) {
  const {stages}=operation;
  const elapsedMs=millis(now-operation.started);
  const span=seconds(operation.duration);
  const encoded=operation.output;
  const reuse=seconds(encoded?.reused);
  const total=job.mode==='clean'?0:seconds(reuse+seconds(encoded?.rendered));
  const clean=job.mode==='danmaku'?'无':job.cleanStreamCopy?'直接封装':encoded?'重编码':'未完成';
  const audio=job.audioStreamCopy?'直接复用':operation.hasAudio===false?'无':encoded?'处理音轨':'未完成';
  const direct=job.mode==='clean'&&job.cleanStreamCopy;
  // A later full encoder retry replaces every assisted picture.
  const assisted=operation.assistedBlocks&&operation.route==='prepared-v9'&&!job.preparationFallback;
  const encoder=direct?'copy':encoderNames.has(job.encoder)?job.encoder:'unknown';
  const rate=elapsedMs&&span&&!operation.failed?Math.round(span*100000/elapsedMs)/100:null;
  const status=operation.yielded?'让位':operation.controller.signal.aborted?'中止':operation.failed?'失败':'完成';
  const work=Object.values(stages);
  const waiting=work.reduce((sum,x)=>sum+millis(x.waitMs),0);
  const parts=['导出 '+job.id,status,job.autoPost?'自动':'手动',operation.route||'准备中',encoder,
    '时长 '+span+' 秒','用时 '+elapsedMs+' ms',rate?'速度 '+rate+' 倍':'',
    '纯净版 '+clean,'音频 '+audio,'礼物和留言 '+(job.gifts?.length||0)+' 条',
    encoded&&job.mode!=='clean'?'弹幕缓存复用 '+reuse+' 秒，待绘制 '+seconds(encoded.rendered)+' 秒':'',
    '渲染 '+(stages.render?.count||0)+' 次','并发峰值 '+(operation.peak||0),
    operation.reducedParallelism?'已停止新增额外并发任务':'',
    assisted?'CPU 协同编码 '+operation.assistedBlocks+' 段，共 '+seconds(operation.assistedSeconds)+' 秒':'',
    operation.assistFallback?'已让硬件接回协同片段':'',
    operation.iconRendererCalls?'图标辅助绘制调用 '+operation.iconRendererCalls+' 次':'',
    operation.delayedTimers?'媒体超时计时器延迟后复查 '+operation.delayedTimers+' 次':'',
    operation.combinedMux?'双版本共用一次原片读取':'',operation.combinedFallback?'双版本分开封装':'',
    operation.parallelClean?'同步封装纯净版':'',operation.parallelAudio?'同步提取音轨':'',operation.parallelMux?'提前合并弹幕版':'',
    operation.compatibilityRepairs?'编码不兼容分片已修复 '+operation.compatibilityRepairs+' 块':'',
    operation.patchCount?'弹幕局部修补 '+operation.patchCount+' 块，重画 '+seconds(operation.patchSeconds)+' 秒':'',
    operation.frontIndexBytes?'预留 MP4 索引 '+operation.frontIndexBytes+' 字节':'',
    operation.indexFallback?'MP4 索引回退':'',
    operation.splits?'局部分段 '+operation.splits+' 次':'',job.resumedExportSteps?'断点复用 '+job.resumedExportSteps+' 步':'',
    job.encoderFallback?'硬编回退':'',job.streamCopyFallback?'原片复制回退':'',job.preparationFallback?'分块回退':'',
    '累计排队 '+waiting+' ms','各任务累计耗时（可并行） '+[
      ['probe','探测'],['media','媒体'],['render','渲染'],['copy','复制'],['audio','音频'],['mux','封装'],['save','保存']
    ].filter(([key])=>stages[key]).map(([key,title])=>title+' '+millis(stages[key].workMs)+' ms').join('，')];
  const metrics={elapsedMs,stages,route:operation.route,durationSeconds:span,speed:rate,peakWorkers:operation.peak||0,
    splits:operation.splits||0,encoder,clean,audio,
    ...(operation.reducedParallelism?{reducedParallelism:true}:{}),
    ...(assisted?{assistedBlocks:operation.assistedBlocks,assistedSeconds:seconds(operation.assistedSeconds)}:{}),
    ...(operation.assistFallback?{assistFallback:operation.assistFallback}:{}),
    ...(operation.iconRendererCalls?{iconRendererCalls:operation.iconRendererCalls}:{}),
    ...(operation.delayedTimers?{delayedTimers:operation.delayedTimers}:{}),
    ...(operation.combinedMux?{combinedMux:true}:{}),...(operation.combinedFallback?{combinedFallback:true}:{}),
    ...(operation.parallelClean?{parallelClean:true}:{}),...(operation.parallelAudio?{parallelAudio:true}:{}),...(operation.parallelMux?{parallelMux:true}:{}),
    ...(operation.compatibilityRepairs?{compatibilityRepairs:operation.compatibilityRepairs}:{}),
    ...(operation.patchCount?{patchCount:operation.patchCount,patchSeconds:seconds(operation.patchSeconds)}:{}),
    ...(operation.frontIndexBytes?{frontIndexBytes:operation.frontIndexBytes}:{}),
    ...(operation.indexFallback?{indexFallback:true}:{}),reusedVideoSeconds:reuse,cacheRatio:total?reuse/total:null};
  return {metrics,summary:parts.filter(Boolean).join('；')};
}
