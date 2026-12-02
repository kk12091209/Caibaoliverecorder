import {isRadioStage} from '../shared/linkmic-labels.js';
import {radioIdentity,radioSeats} from '../shared/radio-layout.js';

export const RADIO_MOTION_SECONDS=.28;
const step=.04,epsilon=.000001;
const sameAnchor=(a,b)=>a.every((value,index)=>Math.abs(value-b[index])<epsilon);
const anchorsFor=event=>isRadioStage(event)?new Map(radioSeats(event.participants).flatMap(({person,anchor})=>{
  const id=radioIdentity(person);
  return id?[[id,anchor]]:[];
})):null;

// Average the targets over a short, finite history. A second seat change
// during a move continues from the current picture, and a seek needs only
// this much lookback to produce the same motion as a full export.
function averagedAnchor(frames,index,time,id,target) {
  const sums=target.map(()=>0);
  let cursor=time,remaining=RADIO_MOTION_SECONDS,oldest=target;
  for(let i=index;i>=0&&remaining>epsilon;i--){
    const {event,anchors}=frames[i],point=anchors?.get(id);
    if(!point||event.end<cursor-epsilon)break;
    const interval=Math.min(remaining,Math.max(0,cursor-event.time));
    for(const [n,value] of point.entries())sums[n]+=value*interval;
    oldest=point;
    remaining-=interval;
    cursor=event.time;
  }
  return sums.map((value,i)=>(value+oldest[i]*remaining)/RADIO_MOTION_SECONDS);
}

export function withRadioMotion(events) {
  const frames=events.map(event=>({event,anchors:anchorsFor(event)}));
  const marks=new Set();
  let movingUntil=0;
  for(const [i,frame] of frames.entries()){
    const previous=frames[i-1];
    if(!frame.anchors||!previous?.anchors||previous.event.end<frame.event.time-epsilon)movingUntil=0;
    else if([...frame.anchors].some(([id,anchor])=>{
      const old=previous.anchors.get(id);
      return old&&!sameAnchor(old,anchor);
    })){
      const start=frame.event.time,end=start+RADIO_MOTION_SECONDS;
      movingUntil=end;
      for(let tick=Math.floor(start/step)+1;tick*step<end-epsilon;tick++)marks.add(tick*step);
      marks.add(end);
    }
    frame.movingUntil=movingUntil;
  }
  if(!marks.size)return events;
  const ticks=[...marks].sort((a,b)=>a-b),result=[];
  let tick=0;
  for(const [index,{event,anchors,movingUntil}] of frames.entries()){
    while(ticks[tick]<=event.time+epsilon)tick++;
    if(!anchors||event.time>=movingUntil-epsilon){result.push(event);continue;}
    for(let start=event.time;start<event.end-epsilon;){
      const end=ticks[tick]<event.end-epsilon? ticks[tick++]:event.end;
      const radioMotion=start>=movingUntil-epsilon?[]:[...anchors].flatMap(([id,target])=>{
        const anchor=averagedAnchor(frames,index,start,id,target);
        return sameAnchor(anchor,target)?[]:[[id,anchor]];
      });
      result.push(radioMotion.length?{...event,time:start,end,radioMotion}:{...event,time:start,end});
      start=end;
    }
  }
  return result;
}
