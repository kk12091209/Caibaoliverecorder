import { ui } from '../shared/ui-copy.js';
import { formatVideoTime } from './video-time.js';

export function hasPreparationWork(entry) {
  return !!entry && entry.reason !== 'selection';
}

export function preparationAction(entry) {
  if (!hasPreparationWork(entry)) return null;
  if(entry.status==='exported'&&entry.reason==='edited')return 'full';
  if (['space', 'disk', 'capacity', 'space-check'].includes(entry.reason)) return 'resume';
  if (['queued', 'preparing', 'waiting'].includes(entry.status)) return 'pause';
  if (['paused', 'error'].includes(entry.status)) return 'resume';
  return null;
}

export function preparationStatus(entry) {
  if (!hasPreparationWork(entry)) return '';
  if (entry.status === 'exported') return entry.reason==='edited'?ui.workbench.弹幕修改尚未导出:ui.workbench.完整弹幕版已导出;
  const status = {
    queued: ui.workbench.等待预处理, preparing: ui.workbench.正在后台预处理,
    waiting: ui.workbench.暂缓预处理, paused: ui.workbench.预处理已暂停,
    ready: ui.workbench.预处理已完成, error: ui.workbench.预处理未完成,
  }[entry.status] || ui.workbench.尚未预处理;
  return entry.scope === 'full' ? ui.preparation.整场状态(status) : ui.preparation.选段状态(status);
}

// Live progress belongs to a specific recording. Never show another room's
// background activity as progress for the material currently being viewed.
export function livePreparationView(session, preparation, entry) {
  if (!session || !['recording', 'waiting'].includes(session.status)) return null;
  if (preparation?.liveEnabled !== true || preparation?.enabled === false) return null;
  if (entry?.reason === 'selection') return null;
  const live = preparation.live;
  const current = live?.sessionId === session.id ? live : null;
  const prepared = entry?.session === session.id ? Math.max(0, Number(entry.preparedSeconds) || 0) : 0;
  const active = current?.active === true;
  const recordingLabel = session.status === 'waiting' ? ui.common.等待重连 : ui.common.录制中;
  const waitingForTail = ['tail', 'metadata', 'warming-up', 'observing', 'source-not-ready'].includes(current?.reason);
  const label = prepared > 0
    ? ui.preparation.提前处理进度(recordingLabel, formatVideoTime(prepared))
    : active ? ui.preparation.录制中正在提前处理
      : waitingForTail ? ui.preparation.录制中等待稳定片段
        : ui.preparation.优先保证录制稍后继续处理;
  const reason=current?.reason;
  const waitNote=reason==='power-saving'?ui.preparation.等待接电:
    reason==='single-recording-required'?ui.preparation.等待单路录制:
    reason==='hardware-unavailable'?ui.preparation.当前硬件不可用:
    ['small-device','picture-budget','layout-budget'].includes(reason)?ui.preparation.录后处理:
    reason==='work-budget'?ui.preparation.预处理休息:
    reason==='foreground'?ui.preparation.前台优先:
    ['recording-observation','health-observation','cpu-observation'].includes(reason)?ui.preparation.录制观察:
    ['index-pressure','ingest-behind'].includes(reason)?ui.preparation.等待录制索引:
    reason==='event-loop-pressure'?ui.preparation.等待响应恢复:
    reason==='recovery-cooldown'?ui.preparation.录制恢复观察:
    reason==='recording-write-pressure'?ui.preparation.等待写入:
    reason==='disabled-for-recording'?ui.preparation.本场暂停:
    ['resources-unavailable','resources-stale','platform-unavailable','resources-unknown'].includes(reason)?ui.preparation.设备检测不可用:
    reason==='thermal-pressure'?ui.preparation.设备过热:
    reason==='thermal-warm'?ui.preparation.等待降温:
    reason==='memory-pressure'?ui.preparation.等待内存:
    ['cpu-busy','cpu-pressure'].includes(reason)?ui.preparation.等待处理器:
    reason==='slow-encoder'?ui.preparation.等待编码恢复:null;
  const note = active
    ? current.tempered ? ui.preparation.降速续做 : current.catchUp ? ui.preparation.追赶预处理
      : (current.mode ? ui.preparation.限速预处理 : ui.preparation.正在利用设备余量提前处理录制优先)
    : waitingForTail ? ui.preparation.新录制的内容稳定后再自动提前处理
      : waitNote||ui.preparation.录制优先处理说明;
  return { label, note, active, waitingNotice:!active&&!!waitNote };
}
