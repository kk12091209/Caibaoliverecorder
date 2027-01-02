import test from 'node:test';
import assert from 'node:assert/strict';
import {ui} from '../shared/ui-copy.js';
import {recordingIndex,roomRecording,shortClock,writerStatus,backgroundSummary,foregroundTask} from '../src/studio-state.js';

const session={id:'a',status:'recording',duration:2736};
const job={session:'a',status:'preparing',scope:'full',preparedSeconds:2400,totalSeconds:2640};
const live={sessionId:'a',writer:'healthy',active:true,blockSeconds:30,tailSeconds:90,writeRecovery:'trial'};

test('editor shows published, eligible and unstable media separately for a continuous recording',()=>{
  const s=backgroundSummary(session,job,live,{},true);
  assert.equal(s.label,ui.studio.低速恢复中);
  assert.deepEqual([s.prepared,s.total,s.percent,s.pending,s.tail,s.separate],[2400,2736,88,240,96,true]);
  assert.deepEqual([s.prepared,s.total,s.pending,s.tail,3720].map(shortClock),['40:00','45:36','04:00','01:36','01:02:00']);
  const near=backgroundSummary({...session,duration:2401},job,live,{},true);
  assert.equal(near.percent,99);
  assert.equal(near.tail,1);
  assert.equal(near.pending,0);
  assert.equal(backgroundSummary({...session,duration:2399},job,live,{},true).percent,100);
  assert.equal(backgroundSummary(session,job,live,{},false).separate,false);
  assert.equal(backgroundSummary(session,{...job,scope:'selection'},live,{},true).total,2640);
  assert.equal(backgroundSummary(session,job,{...live,sessionId:'b'},{},true).separate,false);
  assert.equal(backgroundSummary(session,{...job,reason:'selection'},live,{}),null);
  assert.equal(backgroundSummary(undefined,job,live,{}),null);
  assert.equal(backgroundSummary(session,{...job,session:'b'},live,{}),null);
});

test('health, CPU pacing, writer recovery and protected stops are distinct and scoped to the selected recording',()=>{
  assert.equal(writerStatus(session,live,true).tone,'ok');
  assert.equal(writerStatus(session,live,false).tone,'warning');
  assert.equal(writerStatus({...session,status:'finished'},live,true),null);
  assert.equal(writerStatus({...session,id:'b'},live,true).tone,'idle');
  assert.equal(writerStatus(session,{...live,writer:'index'},true).label,ui.studio.索引延迟);
  const label=changes=>backgroundSummary(session,job,{...live,writeRecovery:null,active:false,...changes},{}).label;
  assert.equal(label({reason:'cpu-busy'}),ui.studio.处理器忙碌);
  assert.equal(label({reason:'work-budget'}),ui.studio.编码间歇);
  assert.equal(label({reason:'disabled-for-recording'}),ui.studio.本场停用);
  assert.equal(label({writeRecovery:'cooldown'}),ui.studio.写入保护);
  assert.equal(label({writeRecovery:'observing'}),ui.studio.观察写入);
  assert.equal(label({active:true,catchUp:true}),ui.studio.正在追赶);
  assert.equal(label({reason:'foreground'}),ui.studio.前台优先);
  assert.notEqual(backgroundSummary(session,{...job,status:'error'},live,{}).label,ui.studio.低速恢复中);
});

test('only an active or actionable export or publication displaces the preparation summary',()=>{
  const prior={status:'failed'},current={status:'running'},next={status:'queued'};
  assert.deepEqual(foregroundTask([next,prior,current],[]),{job:current});
  assert.equal(foregroundTask([{status:'done'}],[{status:'submitted'}]),null);
  assert.deepEqual(foregroundTask([prior],[]),{job:prior,alert:true});
  const unknown={status:'uncertain'},upload={status:'uploading'};
  assert.deepEqual(foregroundTask([next],[unknown]),{posting:unknown,alert:true});
  assert.deepEqual(foregroundTask([prior],[upload]),{posting:upload});
  assert.deepEqual(foregroundTask([next],[]),{job:next});
});

test('room shortcuts resolve the active capture across platforms, never a same-name broadcast',()=>{
  const first={status:'finished',room:42,platform:'bilibili',hostName:'same'};
  const second={...first,status:'recording'};
  const red={...second,room:0,originRoom:'42',platform:'xiaohongshu'};
  const douyin={...red,platform:'douyin',monitoring:[{uid:'1234567891234567890'}]};
  const index=recordingIndex([first,second,red,douyin]);
  assert.equal(roomRecording({platform:'bilibili',roomId:'42'},index),second);
  assert.equal(roomRecording({platform:'xiaohongshu',ownWebRid:'42'},index),red);
  assert.equal(roomRecording({platform:'douyin',uid:'1234567891234567890'},index),douyin);
  assert.equal(roomRecording({platform:'douyin',webRid:'42'},index),douyin);
  assert.equal(roomRecording({platform:'douyin',name:'same',uid:'1234567891234567891'},index),undefined);
});
