import {ui} from '../shared/ui-copy.js';
import {formatVideoTime} from './video-time.js';
import {preparationStatus} from './preparation-state.js';

// Build the shortcut index once per library update. A room or participant
// must match by its persisted identity, even when display names are equal.
export function recordingIndex(sessions){
  const index=new Map();
  function add(platform,id,session){
    if(!id)return;
    const key=platform+':'+id;
    const current=index.get(key);
    if(!current||session.status==='recording'&&current.status!=='recording')index.set(key,session);
  }
  for(const session of sessions){
    if(session.platform==='bilibili'&&session.room>0)add('bilibili',session.room,session);
    if(session.platform==='douyin')
      for(const person of session.monitoring||[])add('douyin-user',person.uid,session);
    if(session.platform==='douyin'||session.platform==='xiaohongshu')add(session.platform,session.originRoom,session);
  }
  return index;
}

export function roomRecording(anchor,index){
  if(anchor.platform==='bilibili')return index.get('bilibili:'+anchor.roomId);
  if(anchor.platform==='douyin'&&anchor.uid){
    const tracked=index.get('douyin-user:'+anchor.uid);
    const own=anchor.ownWebRid&&index.get('douyin:'+anchor.ownWebRid);
    return tracked?.status==='recording'||!own?tracked:own;
  }
  if(anchor.platform==='xiaohongshu'||anchor.platform==='douyin')
    return index.get(anchor.platform+':'+(anchor.ownWebRid||anchor.webRid));
}

export function shortClock(n){
  return formatVideoTime(n).replace(/^00:/,'');
}

export function writerStatus(session,live,online){
  if(!session||!['waiting','recording'].includes(session.status))return null;
  if(session.status==='waiting')return {label:ui.common.等待重连,tone:'warning'};
  if(session.error||!online)return {label:ui.studio.录制异常,tone:'warning'};
  const writer=live?.sessionId===session.id?live.writer:null;
  if(writer==='healthy')return {label:ui.studio.原片正常,tone:'ok'};
  if(writer==='slow')return {label:ui.studio.原片写入慢,tone:'warning'};
  if(writer==='index')return {label:ui.studio.索引延迟,tone:'warning'};
  return {label:writer?ui.studio.核对写入:ui.common.录制中,tone:'idle'};
}


// The footer represents the selected recording. A completed upload or old
// error must not hide an export currently rendering in the same recording.
export function foregroundTask(jobs=[],postings=[]){
  const job=jobs.find(j=>['running','finalizing','saving','cancelling'].includes(j.status));
  const pending=jobs.find(j=>j.status==='queued');
  const notice=postings.find(p=>p.status==='uncertain');
  const transfer=postings.find(p=>['uploading','submitting'].includes(p.status));
  if(job)return {job};
  if(notice)return {posting:notice,alert:true};
  if(transfer)return {posting:transfer};
  if(pending)return {job:pending};
  const posting=postings.find(p=>!['submitted','done','success','cancelled','canceled','simulated'].includes(p.status));
  if(posting)return {posting,alert:!!posting.error||['failed','blocked'].includes(posting.status)};
  const failed=jobs.find(j=>['failed','interrupted','save_failed'].includes(j.status));
  return failed?{job:failed,alert:true}:null;
}

const waitLabels={
  'disabled-for-recording':ui.studio.本场停用,
  'recording-write-pressure':ui.studio.原片写入慢,
  'index-pressure':ui.studio.索引延迟,
  'ingest-behind':ui.studio.索引延迟,
  'work-budget':ui.studio.编码间歇,
  'power-saving':ui.studio.等待接电,
  'thermal-pressure':ui.studio.等待降温,
  'thermal-warm':ui.studio.等待降温,
  'cpu-busy':ui.studio.处理器忙碌,
  'cpu-pressure':ui.studio.处理器忙碌,
  'memory-pressure':ui.studio.内存不足,
  'foreground':ui.studio.前台优先,
  'health-observation':ui.studio.确认稳定,
  'recording-observation':ui.studio.确认稳定,
  'recovery-cooldown':ui.studio.恢复观察中,
  'single-recording-required':ui.studio.多路录制,
  tail:ui.studio.等待写稳,
  'source-not-ready':ui.studio.等待写稳,
  metadata:ui.studio.等待写稳
};

export function backgroundSummary(session,entry,live,view,continuous=false){
  if(!session||!entry||entry.session!==session.id||entry.reason==='selection')return null;
  const current=live?.sessionId===session.id?live:null;
  const recording=session.status==='recording'||session.status==='waiting';
  const full=recording&&entry.scope==='full';
  const total=Math.max(0,Number(full?session.duration:entry.totalSeconds)||0);
  const prepared=Math.min(total,Math.max(0,Number(entry.preparedSeconds)||0));
  const remaining=total-prepared;
  let label=preparationStatus(entry);
  let note=view?.note;
  if(recording&&view&&!entry.paused&&!['paused','error'].includes(entry.status)){
    if(current?.writeRecovery==='trial'){
      label=ui.studio.低速恢复中;note=ui.studio.低速说明;
    }else if(current?.writeRecovery){
      label=current.writeRecovery==='cooldown'?ui.studio.写入保护:ui.studio.观察写入;
      note=ui.studio.恢复观察;
    }else if(current?.active){
      label=current.tempered?ui.studio.限速处理:current.catchUp?ui.studio.正在追赶:ui.studio.正常处理;
    }else if(session.status==='waiting')label=ui.common.等待重连;
    else label=waitLabels[current?.reason]||ui.studio.等待处理;
  }
  if(!recording&&['ready','exported'].includes(entry.status)){
    return {label,scope:entry.scope,recording};
  }
  // Only a single continuous full recording has a predictable block grid.
  // Gaps, edits and changes of source must not turn this into a cache claim.
  const block=current?.blockSeconds;
  const separate=full&&continuous&&[12,30,60].includes(block)&&Number.isFinite(current.tailSeconds)&&current.tailSeconds>=0;
  const sealed=separate?Math.floor(Math.max(0,total-current.tailSeconds)/block)*block:total;
  const pending=Math.max(0,sealed-prepared);
  return {total,prepared,pending,tail:Math.max(0,remaining-pending),separate,
    ratio:total?prepared/total:0,percent:total?Math.min(remaining>0?99:100,Math.round(100*prepared/total)):0,
    label,note,scope:entry.scope,recording};
}
