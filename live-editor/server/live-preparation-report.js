// Approximate wall-clock time spent behind the main gates without
// logging every poll. Never charge a sleep or a missing run of samples.
export const liveWaitLabels=new Map([
  ['work-budget','编码间歇'],['foreground','前台占用'],['recovery-cooldown','异常冷却'],
  ['disabled-for-recording','保护停用'],['already-processing','后台处理'],['health-observation','健康观察'],
  ['recording-observation','等待录制进度'],['source-not-ready','等待素材写稳'],
  ['cpu-observation','等待负载采样'],['cpu-busy','CPU 忙碌'],['thermal-warm','等待降温'],['power-saving','电源限制'],
  ['recording-write-pressure','录制写入延迟'],['index-pressure','索引写入延迟'],['event-loop-pressure','主线程响应延迟'],
  ['slow-encoder','编码过慢'],['ingest-behind','索引积压'],['recording-unhealthy','录制异常'],['memory-pressure','内存不足'],
  ['cpu-pressure','CPU 压力过大'],['thermal-pressure','设备过热'],['processing-failed','处理失败']
]);
const databaseStages=new Map([['begin','等待事务'],['work','事务内处理'],['commit','事务提交']]);
const indexStages=new Map([
  ['open','准备分片'],['write','分片写入'],['barrier','原片与分片顺序同步'],['full','分片完整同步'],
  ['close','关闭分片'],['rename','分片改名'],['stat','分片确认'],['index','索引提交'],['scan','扫描']
]);
export function sampleLiveWait(report,decision,at,io){
  if(!report)return;
  // The writer may finish several appends between editor polls.
  // These peaks are diagnostic only and never grant work or progress.
  if(Number.isFinite(io?.longestWrite)&&io.longestWrite>500)
    report.longestWrite=Math.max(report.longestWrite||0,io.longestWrite);
  if(Number.isSafeInteger(io?.peakQueued)&&io.peakQueued>0)
    report.peakQueued=Math.max(report.peakQueued||0,io.peakQueued);
  if(Number.isSafeInteger(io?.pairedParts)&&io.pairedParts>0)
    report.pairedParts=Math.max(report.pairedParts||0,io.pairedParts);
  if(Number.isFinite(io?.maxPartSyncMs)&&io.maxPartSyncMs>0)
    report.maxPartSyncMs=Math.max(report.maxPartSyncMs||0,io.maxPartSyncMs);
  const gap=at-report.at;
  if(report.wait&&gap>0&&gap<=5000)report[report.wait]=(report[report.wait]||0)+gap;
  if(report.overlap&&gap>0&&gap<=5000)report.sharedRest=(report.sharedRest||0)+gap;
  report.overlap=decision.overlap===true;
  report.at=at;
  report.wait=liveWaitLabels.has(decision.reason)?decision.reason:null;
  if(decision.disabledBy)report.disabledBy=decision.disabledBy;
  report.observing=decision.observing;
  if(decision.haltedBy)report.haltedBy=decision.haltedBy;
  if(decision.verifiedLoop)report.verifiedLoop=(report.verifiedLoop||0)+1;
  if(decision.writerConfirmed)report.writerConfirmed=(report.writerConfirmed||0)+1;
  if(decision.verifiedPending)report.verifiedPending=(report.verifiedPending||0)+1;
  if(decision.verifiedIdle)report.verifiedIdle=(report.verifiedIdle||0)+1;
  // Keep bounded, per-incident evidence, not every health poll. No URLs,
  // account names, paths or comment contents belong in the recording log.
  const event=decision.incident;
  if(event){
    const timings=(report.incidents??=[]);
    const ms=n=>Number.isFinite(n)?Math.round(n):'未知';
    const detail=indexStages.has(event.stage)&&event.stageMs>=50
      ? '（'+indexStages.get(event.stage)+' '+ms(event.stageMs)+'ms）':'';
    const database=event.database;
    const sync=databaseStages.has(database?.step)&&database.ms>=150&&event.stage!=='index'
      ? '（'+databaseStages.get(database.step)+' '+ms(database.ms)+'ms）':'';
    timings.push(`第${ms(event.at)}秒 原片${ms(event.write)}ms 索引${ms(event.index)}ms${detail} 主线程${ms(event.loop)}ms${sync} ${event.active?'编码中':'未编码'} `+
      `此前连续观察${ms(event.observation/1000)}秒 已验证${ms(event.processed)}秒 累计${event.failures}次`);
    if(timings.length>3)timings.shift();
  }
}

const reasons=new Map([
  ['rest-observation','等待长暂停后的有效写入观察'],
  ['io-confirmation','未取得新的原片和索引落盘确认'],['trial-timeout','试跑超过 20 秒'],
  ['index-unconfirmed','索引慢同步未复核'],['trial-observation','试跑采样不完整'],
  ['clock-changed','时钟或采样中断'],['recording-changed','录制源或编辑版本改变'],
  ['single-recording-required','录制路数变化'],['no-block','未发布完整的新编码块'],
  ['source','素材变化或停录'],['user','用户暂停'],['export','导出优先'],
  ['disabled','设置关闭'],['closed','退出'],['recording','录制优先'],
  ['cache-hit','仅检查或复用缓存'],['tail','可用区间已处理，等待尾部写稳'],
  ['metadata','等待弹幕或索引写稳'],['codec','编码参数待确认'],
  ['layout-budget','布局计算达到录制期上限'],['picture-budget','画面规格超过录制期上限']
]);
export const recoveryLabel=key=>reasons.get(key)||liveWaitLabels.get(key)||'试跑中断';

export function reportTrial(diagnostics,report,{id,token,live},elapsedMs){
  const kind=token.loopTrial?'主线程':token.resting?'长暂停恢复':token.separate?'分时写入和主线程':token.writeTrial?'录中写入':'开录写入';
  const wait=token.retryMs?`，至少 ${Math.ceil(token.retryMs/1000)} 秒后重新观察`:'，本场保持暂停';
  const reason=token.trialReason==='no-block'&&token.noBlock?token.noBlock:token.trialReason;
  const result=token.recovered?'通过':recoveryLabel(reason)+wait;
  const number=token.attempt||1;
  const {write,index,loop}=token.lastDelay||{};
  const samples=[Number.isFinite(loop)&&`主线程 ${Math.round(loop)} ms`,
    Number.isFinite(write)&&`原片 ${Math.round(write)} ms`,Number.isFinite(index)&&`索引 ${Math.round(index)} ms`,
    Number.isFinite(token.lastCpu)&&`CPU ${Math.round(token.lastCpu*100)}%`,
    (token.loopTrial||token.writeTrial)&&(token.measured?'有编码中采样':'尚无编码中采样')].filter(Boolean);
  // Emit each attempt immediately, including a cancellation at stop. The
  // compact session summary retains just the final result and total count.
  diagnostics?.record('预处理',`录像 ${id}，${kind}第 ${number} 次试跑，录像第 ${Math.round(token.startSeconds)} 秒，`+
    `读速 ${live.pace?.readRate??'常规'}，用时 ${Math.round(elapsedMs)} ms，${[...samples,result].join('，')}`,{important:true});
  if(!report)return;
  if(token.recovered)delete report.haltedBy;
  if(token.loopTrial){
    if(token.recovered)report.loopSeconds??=token.blockSeconds;
    report.loopTrial=(token.recovered?'主线程恢复后低速试跑通过，逐步恢复处理':'主线程恢复后试跑未通过，'+result)+
      `，共试跑 ${number} 次`;
  }else if(token.writeTrial){
    report.writeTrial=token.recovered?'录中写入恢复后低速试跑通过':'录中写入试跑未通过，'+result;
    if(number>1)report.writeTrial+='，共试跑 '+number+' 次';
    if(token.recovered)report.resumedSeconds??=token.blockSeconds;
  }else report.startupTrial=token.recovered?'写入恢复后低速试跑通过，本场不再缩短间歇':'低速试跑未通过，'+result;
}
