import { ui } from './ui-copy.js';
import { containedVideoFrame } from './video-geometry.js';

// Coordinates are relative to the encoded video, including its own padding.
// Browser letterboxing and export letterboxing are applied only at rendering.
export function validRect(rect) {
  return rect && ['x','y','w','h'].every(key=>Number.isFinite(rect[key])) &&
    rect.x>=0 && rect.y>=0 && rect.w>0 && rect.h>0 &&
    rect.x+rect.w<=1.001 && rect.y+rect.h<=1.001;
}
export const labelText=value=>typeof value==='string'
  ? Array.from(value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'').trim()).slice(0,80).join('') : '';
export function participantName(person) {
  const name=labelText(person.name);
  if(name)return name;
  if(person.id)return `ID ${person.id}`;
  return person.linkId?ui.linkmic.连麦编号(person.linkId):'';
}
export function labelGeometry(person,width,height,sourceWidth=width,sourceHeight=height) {
  if(!validRect(person)||![width,height,sourceWidth,sourceHeight].every(n=>Number.isFinite(n)&&n>0))return null;
  const frame=containedVideoFrame(width,height,sourceWidth,sourceHeight),frameWidth=frame.width,frameHeight=frame.height;
  const left=frame.left+person.x*frameWidth,top=frame.top+person.y*frameHeight;
  const tileWidth=person.w*frameWidth,tileHeight=person.h*frameHeight;
  const size=Math.min(Math.max(9,Math.min(frameWidth,frameHeight)*.022),tileHeight*.16,tileWidth*.16);
  if(size<1)return null;
  const inset=Math.max(size*.45,2),maxWidth=Math.max(0,tileWidth-2*inset);
  // The same conservative truncation is used by CSS and ASS, with a final clip
  // to the tile. Very long IDs/names cannot spill into a neighbouring anchor.
  const text=fitText(participantName(person),size,maxWidth);
  const audioOnly=person.audioOnly===true&&!person.owner;
  const align=person.labelAlign==='left'?'left':'right';
  const avatarSize=Math.min(tileWidth*.56,tileHeight*.62);
  return {text,size,x:align==='left'?left+inset:left+tileWidth-inset,y:top+tileHeight-inset,left,top,audioOnly,align,
    avatar:audioOnly?person.avatarUrl:'',avatarSize,
    avatarX:left+(tileWidth-avatarSize)/2,avatarY:top+Math.max(0,(tileHeight-size*1.8-avatarSize)/2),
    right:left+tileWidth,bottom:top+tileHeight,maxWidth};
}
export function linkmicEventAt(events,time) {
  let low=0,high=events.length;
  while(low<high){const mid=(low+high)>>1;if(events[mid].time<=time)low=mid+1;else high=mid;}
  const event=events[low-1];
  return event&&time<event.end?event:null;
}
export const labelsAt=(events,time)=>linkmicEventAt(events,time)?.participants??[];

export function isRadioStage(event) {
  if(event?.mode!=='radio'||!event.participants?.length)return false;
  if(event.layout==='douyin-radio')return true;
  return event.syntheticRadioVideo===true && (event.seatCount>0 ||
    event.participants.some(p=>!p.owner && !p.host && (p.position>0 || p.id || p.name || p.linkId)));
}

export const radioColors=Object.freeze({background:'#10213f',avatar:'#314d70',empty:'#263953',
  border:'#58728b',speaking:'#68dccb',silhouette:'#aac7d8',caption:'#afc4d3'});

const charWidth=char=>/[\x20-\x7e]/.test(char)?.62:1;
function fitText(name,size,space) {
  let text='',units=0;
  for(const char of Array.from(name)){
    const next=charWidth(char);
    if((units+next+1)*size>space)return text+'…';
    text+=char;units+=next;
  }
  return text;
}

function radioSubtitleCards(event,width,height) {
  const cue=event.radioSubtitle;
  if(!cue?.linkId || !Number.isInteger(cue.position) || cue.position<0 || cue.position>8)return [];
  const occupants=event.participants.filter(person=>person.position===cue.position);
  const speaker=occupants[0],text=labelText(cue.text);
  if(!text || occupants.length!==1 || speaker.linkId!==cue.linkId || speaker.empty===true)return [];
  const left=width*.661,right=width*.976,maxWidth=right-left,size=Math.min(width,height)*.030;
  const lines=[];
  let line='',units=0;
  for(const char of text) {
    const next=charWidth(char);
    if((units+next)*size>maxWidth && line){
      lines.push(line);
      if(lines.length===3){lines[2]=Array.from(lines[2]).slice(0,-1).join('')+'…';line='';break;}
      line='';units=0;
    }
    line+=char;units+=next;
  }
  if(line)lines.push(line);
  const role=speaker.owner?'房主':cue.position===0?'主麦':cue.position+' 号麦';
  const heading=labelText(speaker.name)||role;
  const step=size*1.38,top=height*.295-step*(lines.length+1)/2;
  return [fitText(heading,size*.85,maxWidth),...lines].map((text,i)=>{
    const y=top+(i+1)*step;
    return {radio:true,subtitle:true,textOnly:true,text,align:'left',ink:i?'':radioColors.speaking,size:i?size:size*.85,
      x:left,y,left,right,top:y-step,bottom:y+1,maxWidth};
  });
}

// The screen template supplies fixed positions. The roster supplies identity;
// its array order is never used to assign a microphone or choose a host.
function radioCards(event,width,height) {
  const people=event.participants;
  const mainSeat=people.filter(p=>p.position===0);
  const mainCandidates=mainSeat.length?mainSeat:people.filter(p=>p.position==null && (p.host||p.owner));
  const head=mainCandidates.length===1?mainCandidates[0]:null;
  const seats=new Map(),unplaced=[];
  for(const person of people){
    if(person===head||person.position===0)continue;
    if(!Number.isInteger(person.position)||person.position<1||person.position>8){
      if(person.name)unplaced.push(labelText(person.name));
      continue;
    }
    // A conflicting report cannot identify either occupant of this microphone.
    seats.set(person.position,seats.has(person.position)?null:person);
  }
  const cards=[],unit=Math.min(width,height);
  function card(person,position,cx,cy,size) {
    const host=position===0,occupied=!!person && person.empty!==true;
    const avatarSize=host?Math.min(width*.25,height*.20):Math.min(width*.145,height*.113);
    const avatarX=cx-avatarSize/2,avatarY=cy-avatarSize/2;
    const name=occupied?(labelText(person.name)||(person.id?'ID '+labelText(String(person.id)):'')):'';
    const seat=host?(person?.owner?'房主':'主麦'):position+' 号麦';
    const text=name||seat;
    const notes=[];
    if(name)notes.push(seat);
    if(!host && person?.owner)notes.push('房主');
    if(person?.empty===true)notes.push('空麦');
    if(occupied && person.muted===true)notes.push('已闭麦');
    else if(occupied && person.speaking===true)notes.push('正在发言');
    const maxWidth=host?width*.72:width*.215;
    const labelY=cy+avatarSize/2+size*1.34;
    cards.push({person,radio:true,position,occupied,speaking:occupied&&person.speaking===true&&person.muted!==true,
      text:fitText(text,size,maxWidth),size,x:cx,y:labelY,align:'center',maxWidth,
      caption:notes.join(' · '),captionSize:size*.73,captionY:labelY+size*.98,
      left:cx-maxWidth/2,right:cx+maxWidth/2,top:avatarY-size*.24,bottom:labelY+size*1.12,
      avatarSize,avatarX,avatarY,avatar:occupied?person.avatarUrl:'',audioOnly:true});
  }
  if(mainCandidates.length)card(head,0,width*.5,height*.295,unit*.047);
  const capacity=Number.isInteger(event.seatCount)?Math.min(8,Math.max(0,event.seatCount)):0;
  for(let position=1;position<=8;position++){
    if(position>capacity&&!seats.has(position))continue;
    const index=position-1;
    card(seats.get(position),position,width*(.155+.23*(index%4)),height*(.568+.195*Math.floor(index/4)),unit*.035);
  }
  if(unplaced.length){
    const size=unit*.031,maxWidth=width*.92;
    cards.push({radio:true,textOnly:true,align:'center',text:fitText('连麦中 · '+unplaced.join('、'),size,maxWidth),
      size,maxWidth,x:width/2,y:height*.985,left:width*.04,right:width*.96,top:height*.985-size*1.3,bottom:height});
  }
  return cards.concat(radioSubtitleCards(event,width,height));
}

// Preview passes the visible video rectangle. Export passes the full output
// canvas; ordinary video rectangles remain relative to their encoded source.
export function linkmicCards(event,width,height,sourceWidth=width,sourceHeight=height) {
  if(!event||!(width>0 && height>0))return [];
  if(event.mode==='radio')return isRadioStage(event)?radioCards(event,width,height):[];
  return event.participants.flatMap(person=>{
    const geometry=labelGeometry(person,width,height,sourceWidth,sourceHeight);
    return geometry?[{...geometry,person}]:[];
  });
}
