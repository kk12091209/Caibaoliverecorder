import { ref, computed } from 'vue';
import { ui } from '../shared/ui-copy.js';
import { formatFrameTime, formatVideoTime, frameTimePosition } from './video-time.js';
import { recordingTimeAt, positionAtRecordingInput, toRecordingInput, recordingTimeBounds } from './recording-time.js';
import { previewFrameAt, videoFrameRate } from '../shared/preview-position.js';

/** Keeps editable time strings separate from precise marker positions. */
export function useClipMarkers({
  selected, detail, activeSession, selectionReady, duration, canPreview,
  position, frameRateAt, playFrom, tell
}) {
  const positionMode=ref('video'),startDateText=ref(''),endDateText=ref('');
  const startText=ref(''),endText=ref(''),startExact=ref(null),endExact=ref(null);
  const startMarked=ref(false),endMarked=ref(false);
  const marksComplete=computed(()=>startMarked.value&&endMarked.value);
  const markerLabel=computed(()=>marksComplete.value?ui.clipMarkers.重新标记:
    startMarked.value||endMarked.value?ui.clipMarkers.标记另一点:ui.clipMarkers.标记点);
  const draftStart=computed(()=>markerTime('start',startMarked.value));
  const draftEnd=computed(()=>markerTime('end',endMarked.value));
  const draftDuration=computed(()=>draftStart.value!==null&&draftEnd.value!==null&&draftEnd.value>draftStart.value?draftEnd.value-draftStart.value:null);
  const clockBounds=computed(()=>recordingTimeBounds(activeSession.value,detail.value?.sources||[],duration.value));
  const canUseRecordingTime=computed(()=>selectionReady.value&&activeSession.value?.room>0&&!!clockBounds.value);
  const markerError=computed(()=>{for(const which of ['start','end']){if(!(which==='start'?startMarked.value:endMarked.value))continue;try{readMark(which);}catch(e){return (which==='start'?ui.workbench.起点:ui.workbench.终点)+e.message;}}return '';});

  function parse(text){
    const fields=text.split(':');
    if(fields.length===4&&fields.every(field=>/^\d+$/.test(field))){
      const [hours,minutes,seconds,frame]=fields.map(Number),second=hours*3600+minutes*60+seconds;
      const time=frameTimePosition(second,frame,frameRateAt(second));
      if(minutes<60&&seconds<60&&Number.isFinite(time))return time;
    }
    const values=fields.map(Number);
    if(fields.length<=3&&fields.every(field=>field.trim())&&values.every(value=>Number.isFinite(value)&&value>=0)){
      const time=values.reduce((a,b)=>a*60+b,0);if(Number.isFinite(time))return time;
    }
    throw new Error(ui.workbench.视频时间格式错误);
  }
  function readMark(which){
    if(!selectionReady.value)throw new Error(ui.workbench.请等待素材加载完成);
    if(!(which==='start'?startMarked.value:endMarked.value))throw new Error(ui.workbench.请填写视频时间);
    if(positionMode.value==='recording')return positionAtRecordingInput(which==='start'?startDateText.value:endDateText.value,activeSession.value,detail.value?.sources||[],duration.value,which==='start'?startExact.value:endExact.value);
    const text=(which==='start'?startText.value:endText.value).trim();
    if(!text)throw new Error(ui.workbench.请填写视频时间);
    const exact=which==='start'?startExact.value:endExact.value;
    const t=Number.isFinite(exact)&&text===formatVideoTime(exact)?exact:parse(text);
    if(t<=duration.value+.000001)return Math.min(t,duration.value);
    if(which==='end'&&/^(?:\d+:){0,2}\d+$/.test(text)&&t===Math.round(duration.value))return duration.value;
    throw new Error(ui.workbench.超出已录制范围);
  }
  function markerTime(which,marked){if(!marked||!selected.value)return null;try{return readMark(which);}catch{return null;}}
  function inputMark(which,text){
    const marked=!!text.trim(),recording=positionMode.value==='recording';
    if(which==='start'){startMarked.value=marked;(recording?startDateText:startText).value=text;}
    else{endMarked.value=marked;(recording?endDateText:endText).value=text;}
  }
  function markText(which,t){
    const stamp=recordingTimeAt(t,activeSession.value,detail.value?.sources||[]),dateText=Number.isFinite(stamp)?toRecordingInput(stamp,false):'';
    if(which==='start'){startMarked.value=true;startExact.value=t;startText.value=formatVideoTime(t);startDateText.value=dateText;}
    else{endMarked.value=true;endExact.value=t;endText.value=formatVideoTime(t);endDateText.value=dateText;}
  }
  function setPositionMode(mode){
    if(mode===positionMode.value||!selected.value||mode==='recording'&&!canUseRecordingTime.value)return;
    let start,end;
    try {
      start=startMarked.value?readMark('start'):null;
      end=endMarked.value?readMark('end'):null;
    } catch(error) {
      tell(error.message);
      return;
    }
    if(start===null)clearMark('start');else markText('start',start);
    if(end===null)clearMark('end');else markText('end',end);
    positionMode.value=mode;
  }
  function commitMark(which,pickedTime){
    if(pickedTime===undefined&&!(which==='start'?startMarked.value:endMarked.value)){
      clearMark(which);return;
    }
    try{
      const time=pickedTime??readMark(which);
      const other=which==='start'?draftEnd.value:draftStart.value;
      if(other!==null&&(which==='start'?time>other:time<other))setPair(time,other);
      else markText(which,time);
      previewMark(time);
    }catch(error){tell(error.message);}
  }
  // I/O still target an endpoint when editing a pair. With only one mark
  // either key pairs with it, even when the second time comes first.
  function setMark(which){
    if(!canPreview.value)return;
    if(startMarked.value!==endMarked.value)return placeMarker();
    if(!marksComplete.value)return markText(which,position.value);
    pairWith(which==='start'?'end':'start',position.value);
  }
  function sameFrame(first,second) {
    const sources=detail.value?.sources||[];
    const a=previewFrameAt(sources,first),b=previewFrameAt(sources,second);
    if(a.source!==b.source)return false;
    const start=a.source?.start??0;
    const fps=videoFrameRate(a.source?.metadata?.fps??frameRateAt(first));
    return formatFrameTime(a.time-start,fps)===formatFrameTime(b.time-start,fps);
  }
  function placeMarker(){
    if(!canPreview.value)return;
    const time=position.value;
    if(marksComplete.value){clearDraftMarks();markText('start',time);return;}
    if(!startMarked.value&&!endMarked.value){markText('start',time);return;}
    pairWith(startMarked.value?'start':'end',time);
  }
  function pairWith(which,time){
    try{
      const other=readMark(which);
      if(sameFrame(other,time)){tell(ui.clipMarkers.相同位置);return;}
      setPair(time,other);
    }catch(error){tell(error.message);}
  }
  function setPair(first,second){
    markText('start',Math.min(first,second));
    markText('end',Math.max(first,second));
  }
  function clearMark(which){
    if(which==='start'){startMarked.value=false;startExact.value=null;startText.value='';startDateText.value='';}
    else{endMarked.value=false;endExact.value=null;endText.value='';endDateText.value='';}
  }
  function recordingMarkTime(which,text){
    return positionAtRecordingInput(text,activeSession.value,detail.value?.sources||[],duration.value,which==='start'?startExact.value:endExact.value);
  }
  function recordingInitial(which){
    const current=which==='start'?draftStart.value:draftEnd.value;
    const stamp=recordingTimeAt(current??position.value,activeSession.value,detail.value?.sources||[]);
    return clockBounds.value?toRecordingInput(Math.max(clockBounds.value.min,Math.min(clockBounds.value.max,stamp??clockBounds.value.min)),false):'';
  }
  function dragMark(which,time){markText(which,time);}
  function previewMark(time){void playFrom(time,false);}
  function clearDraftMarks(){
    startMarked.value=false;endMarked.value=false;startExact.value=null;endExact.value=null;
    startText.value='';endText.value='';startDateText.value='';endDateText.value='';
  }
  return {
    positionMode, startText, endText, startDateText, endDateText, startMarked, endMarked, marksComplete,
    markerLabel, draftStart, draftEnd, draftDuration, clockBounds, canUseRecordingTime, markerError,
    readMark, inputMark, setPositionMode, commitMark, setMark, placeMarker, clearMark,
    recordingMarkTime, recordingInitial, dragMark, previewMark, clearDraftMarks
  };
}
