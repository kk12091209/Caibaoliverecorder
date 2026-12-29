import test from 'node:test';
import assert from 'node:assert/strict';
import { hasPreparationWork, livePreparationView, preparationAction, preparationStatus } from '../src/preparation-state.js';

const session = { id: 'current', status: 'recording' };
const state = (live = {}) => ({ enabled: true, liveEnabled: true, live: { sessionId: 'current', ...live } });

test('录中提示只在总开关和录中开关同时打开时显示，已结束素材保留原有状态', () => {
  assert.equal(livePreparationView(session, {}), null);
  assert.equal(livePreparationView(session, { ...state(), enabled: false }), null);
  assert.equal(livePreparationView(session, { ...state(), liveEnabled: false }), null);
  assert.equal(livePreparationView({ ...session, status: 'finished' }, state()), null);
});

test('录中进度与当前素材匹配，已提前处理的时长在退让时仍显示', () => {
  const entry = { session: 'current', preparedSeconds: 120, totalSeconds: 240 };
  const active = livePreparationView(session, state({ active: true }), entry);
  assert.equal(active.label, '录制中 · 已提前处理 00:02:00');
  assert.equal(active.active, true);
  const waiting = livePreparationView(session, state({ active: false, reason: 'recording-unhealthy' }), entry);
  assert.equal(waiting.label, active.label);
  assert.match(waiting.note, /优先保证录制/);
  assert.equal(waiting.active, false);
  assert.equal(livePreparationView({ ...session, status: 'waiting' }, state({ active: false }), entry).label, '等待重连 · 已提前处理 00:02:00');
});

test('不把其他房间的后台处理显示为当前素材的进度或活动', () => {
  const view = livePreparationView(session, state({ active: true, sessionId: 'other' }), { session: 'other', preparedSeconds: 120 });
  assert.equal(view.label, '优先保证录制，稍后继续处理');
  assert.equal(view.active, false);
});

test('尾部缓冲等待与实际处理区分显示，不泄露调度参数', () => {
  assert.equal(livePreparationView(session, state({ reason: 'tail' })).label, '录制中 · 等待稳定片段');
  assert.equal(livePreparationView(session, state({ active: true })).label, '录制中 · 正在提前处理');
  assert.equal(livePreparationView(session, state({ reason: 'work-budget' })).label, '优先保证录制，稍后继续处理');
});

test('无选段时隐藏任务详情，仅显示实际范围的预处理进度', () => {
  const empty = { session: 'current', scope: 'selection', status: 'waiting', reason: 'selection' };
  for (const row of [undefined, empty]) {
    assert.equal(hasPreparationWork(row), false);
    assert.equal(preparationStatus(row), '');
    assert.equal(preparationAction(row), null);
  }
  assert.equal(livePreparationView(session, state({ reason: 'selection' }), empty), null);
  const selected = { ...empty, status: 'ready', reason: '' };
  assert.equal(preparationStatus(selected), '已选片段 · 预处理已完成');
  assert.equal(preparationAction(selected), null);
  const full = { ...selected, scope: 'full' };
  assert.equal(preparationStatus(full), '整场 · 预处理已完成');
  assert.equal(preparationAction({ ...full, status: 'preparing' }), 'pause');
  assert.equal(preparationAction({ ...selected, status: 'paused' }), 'resume');
  assert.equal(preparationAction({ ...selected, status: 'waiting', reason: 'space' }), 'resume');
});

test('录中等待原因区分电源、硬件、资源检测和压力，只解释当前这一路',()=>{
  for(const [reason,message] of [['power-saving',/电源/],['hardware-unavailable',/编码器/],
    ['platform-unavailable',/负载/],['memory-pressure',/空闲/],['single-recording-required',/多路/]]){
    const view=livePreparationView(session,state({reason}));
    assert.equal(view.waitingNotice,true);assert.match(view.note,message);
    assert.equal(livePreparationView(session,state({reason,sessionId:'other'})).waitingNotice,false);
  }
});

test('edited drafts clearly distinguish the existing export from the current version',()=>{
  const current={scope:'full',status:'exported',reason:''};
  assert.equal(preparationAction(current),null);
  assert.equal(preparationStatus(current),'完整弹幕版已导出');
  const edited={...current,reason:'edited'};
  assert.equal(preparationAction(edited),'full');
  assert.match(preparationStatus(edited),/尚未重新导出/);
});

test('录制预处理显示限速、等待资源和留到录后处理的原因',()=>{
  const paced=livePreparationView(session,state({active:true,mode:'software'}));
  assert.match(paced.note,/限速/);assert.equal(paced.waitingNotice,false);
  for(const reason of ['picture-budget','small-device','layout-budget']){
    const paused=livePreparationView(session,state({reason}));
    assert.match(paused.note,/录制结束/);assert.equal(paused.waitingNotice,true);
  }
  assert.match(livePreparationView(session,state({reason:'work-budget'})).note,/稍后/);
});

test('监测、录制压力、前台优先和本场停用给出不同说明',()=>{
  for(const [reason,message] of [['health-observation',/确认/],['recording-write-pressure',/保存原片/],
    ['foreground',/预览/],['disabled-for-recording',/本场/]]){
    const view=livePreparationView(session,state({reason}));
    assert.equal(view.waitingNotice,true);assert.match(view.note,message);
  }
  assert.match(livePreparationView(session,state({reason:'source-not-ready'})).label,/稳定片段/);
});

test('加速提示只在当前录像确实在赶进度时出现',()=>{
  assert.match(livePreparationView(session,state({active:true,catchUp:true,mode:'hardware'})).note,/空闲时间加快处理/);
  for(const live of [{active:false,catchUp:true},{active:true,catchUp:true,sessionId:'other'},{active:true,mode:'software'}])
    assert.doesNotMatch(livePreparationView(session,state(live)).note,/加快处理/);
});

test('索引变慢、应用响应慢和异常后观察的提示不误报原片写入',()=>{
  for(const [reason,message] of [['index-pressure',/索引/],['ingest-behind',/索引/],['event-loop-pressure',/响应/],['recovery-cooldown',/恢复/]]){
    const view=livePreparationView(session,state({reason}));
    assert.equal(view.waitingNotice,true);assert.match(view.note,message);
  }
});

test('硬件降速处理和温度、CPU、内存等待单独展示',()=>{
  for(const [reason,pattern] of [['thermal-warm',/略热/],['thermal-pressure',/温度过高/],
    ['cpu-busy',/CPU/],['memory-pressure',/内存/],['slow-encoder',/编码/]]){
    const view=livePreparationView(session,state({reason}));
    assert.ok(view.waitingNotice);
    assert.match(view.note,pattern);
  }
  const slow=livePreparationView(session,state({active:true,tempered:true,mode:'hardware'}));
  assert.ok(!slow.waitingNotice);assert.match(slow.note,/降低/);
});
