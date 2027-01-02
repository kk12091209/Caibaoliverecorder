import test from 'node:test';
import assert from 'node:assert/strict';
import { ref } from 'vue';
import { useClipMarkers } from '../src/use-clip-markers.js';

function fixture(length=480){
  const position=ref(0),canPreview=ref(true),messages=[];
  const source={start:0,duration:length,wall:'2026-11-08T15:58:00Z',metadata:{fps:25}};
  const detail=ref({sources:[source]});
  const markers=useClipMarkers({selected:ref('fixture'),detail,activeSession:ref({room:1,status:'finished',created:source.wall}),selectionReady:ref(true),duration:ref(length),canPreview,position,frameRateAt:()=>25,playFrom:()=>{},tell:message=>messages.push(message)});
  const place=time=>{position.value=time;markers.placeMarker();};
  return {markers,position,place,detail,messages,canPreview};
}

test('two marks sort in either direction, and a complete pair restarts explicitly',()=>{
  const {markers:m,place}=fixture();
  place(240);assert.equal(m.draftDuration.value,null);
  place(180);assert.equal(m.readMark('start'),180);assert.equal(m.readMark('end'),240);
  place(240);assert.equal(m.endMarked.value,false);
  place(360);assert.equal(m.readMark('start'),240);assert.equal(m.readMark('end'),360);
});

test('clearing either endpoint keeps the other ready to pair, and clearing all removes both clocks',()=>{
  for(const which of ['start','end']){
    const {markers:m,place}=fixture();place(180);place(240);m.clearMark(which);
    assert.equal(m.draftDuration.value,null);
    place(120);assert.equal(m.readMark('start'),120);assert.equal(m.readMark('end'),which==='start'?240:180);
    m.clearDraftMarks();
    assert.equal(m.startDateText.value,'');assert.equal(m.endDateText.value,'');
    assert.throws(()=>m.readMark('start'));assert.throws(()=>m.readMark('end'));
  }
});

test('different frames can share a displayed second without forming a zero-frame range',()=>{
  const {markers:m,place,messages}=fixture();place(3.04);place(3.040001);
  assert.equal(m.endMarked.value,false);assert.equal(messages.length,1);
  place(3.08);assert.ok(Math.abs(m.draftDuration.value-.04)<1e-9);
  assert.equal(m.startText.value,'00:00:03');
  assert.equal(m.endText.value,'00:00:03');
  m.commitMark('start');m.commitMark('end');
  assert.equal(m.readMark('start'),3.04);
  assert.equal(m.readMark('end'),3.08);
});

test('recording picker and mode changes retain exact frames even though its clock shows seconds',()=>{
  const {markers:m,place}=fixture();place(120.04);place(180.08);
  m.setPositionMode('recording');
  assert.equal(m.startDateText.value,'2026-11-09T00:00:00');
  assert.equal(m.recordingMarkTime('start',m.startDateText.value),120.04);
  m.setPositionMode('video');assert.equal(m.readMark('start'),120.04);assert.equal(m.readMark('end'),180.08);
});

test('empty recording picker defaults to playback time and rejects gaps and out-of-bounds choices',()=>{
  const {markers:m,position,detail}=fixture();position.value=240;
  assert.equal(m.recordingInitial('start'),'2026-11-09T00:02:00');
  detail.value.sources=[{start:0,duration:60,wall:'2026-11-08T15:58:00Z'},{start:120,duration:360,wall:'2026-11-08T16:00:00Z'}];
  assert.throws(()=>m.recordingMarkTime('start','2026-11-08T23:59:30'),/间隙/);
  assert.throws(()=>m.recordingMarkTime('start','2026-11-09T00:07:00'),/结束时间/);
  assert.equal(m.startMarked.value,false);
});

test('invalid manual input is preserved for correction when pairing, and unavailable preview cannot place marks',()=>{
  const {markers:m,place,canPreview,messages}=fixture();
  m.inputMark('start','invalid');place(10);assert.equal(m.startText.value,'invalid');assert.equal(m.endMarked.value,false);assert.equal(messages.length,1);
  m.clearDraftMarks();canPreview.value=false;place(0);assert.equal(m.startMarked.value,false);
});

test('precise manual inputs normalize to seconds while retaining their original positions',()=>{
  const {markers:m}=fixture();
  m.inputMark('start','00:00:03:02');m.commitMark('start');
  m.inputMark('end','3.24');m.commitMark('end');
  assert.equal(m.startText.value,'00:00:03');
  assert.equal(m.endText.value,'00:00:03');
  assert.equal(m.readMark('start'),3.08);
  assert.equal(m.readMark('end'),3.24);
});

test('restoring rounded input text before committing restores the original exact frame',()=>{
  const {markers:m,place}=fixture();
  place(2.08);place(2.4);
  m.inputMark('end','00:00:03');
  assert.equal(m.readMark('end'),3);
  m.inputMark('end','');
  assert.equal(m.draftDuration.value,null);
  m.inputMark('end','00:00:02');
  assert.equal(m.readMark('end'),2.4);
  assert.ok(Math.abs(m.draftDuration.value-.32)<1e-9);
  m.commitMark('end');
  m.setPositionMode('recording');
  m.setPositionMode('video');
  assert.equal(m.readMark('end'),2.4);
  m.inputMark('end','');
  m.commitMark('end');
  m.inputMark('end','00:00:02');
  assert.equal(m.readMark('end'),2);
});

test('only the upward-rounded whole-second end label can resolve to the precise tail',()=>{
  const {markers:m}=fixture(11.6);
  m.inputMark('end','00:00:12');
  assert.equal(m.readMark('end'),11.6);
  for(const invalid of ['13','11.7','12.0','00:00:12:00']){
    m.inputMark('end',invalid);
    assert.throws(()=>m.readMark('end'),/超出已录制范围/);
  }
  m.inputMark('start','00:00:12');
  assert.throws(()=>m.readMark('start'),/超出已录制范围/);
});

test('marking adjacent frames in a different-rate source uses its local frames',()=>{
  const {markers:m,place,detail}=fixture(20);
  detail.value.sources=[{start:0,duration:10,metadata:{fps:25}},{start:10,duration:10,metadata:{fps:60}}];
  place(10+2/60);place(10+3/60);
  assert.equal(m.readMark('start'),10+2/60);
  assert.equal(m.readMark('end'),10+3/60);
});

test('a precise five minute mark survives a later mark at three minutes in either clock',()=>{
  for(const mode of ['video','recording']){
    const {markers:m,place}=fixture(7200);
    m.setPositionMode(mode);
    assert.equal(m.markerLabel.value,'标记点');
    place(300.08);
    assert.equal(m.markerLabel.value,'标记另一点');
    place(300.080001);
    assert.equal(m.draftStart.value,300.08);
    assert.equal(m.draftEnd.value,null);
    place(180.04);
    assert.equal(m.draftStart.value,180.04);
    assert.equal(m.draftEnd.value,300.08);
    assert.equal(m.markerLabel.value,'重新标记');
    m.setPositionMode(mode==='video'?'recording':'video');
    assert.equal(m.draftEnd.value,300.08);
  }
});

test('I/O can pair a lone marker in either direction without overwriting it',()=>{
  for(const key of ['start','end'])for(const second of ['start','end']){
    const {markers:m,position}=fixture();
    position.value=300.04;m.setMark(key);
    position.value=180.08;m.setMark(second);
    assert.equal(m.draftStart.value,180.08);
    assert.equal(m.draftEnd.value,300.04);
    position.value=190.04;m.setMark('start');
    assert.equal(m.draftStart.value,190.04);
    assert.equal(m.draftEnd.value,300.04);
  }
});

test('an earlier typed or picked second point is sorted with the exact first point',()=>{
  const {markers:m,place}=fixture();
  place(300.08);
  m.inputMark('end','03:00');m.commitMark('end');
  assert.equal(m.draftStart.value,180);assert.equal(m.draftEnd.value,300.08);
  m.clearMark('start');m.setPositionMode('recording');
  m.commitMark('start',320.04);
  assert.equal(m.draftStart.value,300.08);assert.equal(m.draftEnd.value,320.04);
});
