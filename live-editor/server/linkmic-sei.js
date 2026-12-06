import { validRect, labelText } from '../shared/linkmic-labels.js';
import { archivedRadioCapacity, CHORUS_SCENE, RADIO_SCENE, validRadioLayoutId } from '../shared/radio-layout.js';
import { BILI_LAYOUTS, BILI_LAYOUT_VERSION } from './bilibili-layouts.js';
import { biliCameraLayout, douyinCameraLayout } from './recording-layout.js';

const MAX_SEI=128*1024;
export const DOUYIN_VIDEO_LINKMIC_SCENE=20;
export const DOUYIN_NUMBERED_VIDEO_SCENE=12;
export const DOUYIN_NUMBERED_VIDEO_LAYOUT=43;
export const DOUYIN_NUMBERED_VIDEO_VERSION=29;
const identifier=value=>typeof value==='string'&&/^[\w-]{1,100}$/.test(value)?value:
  Number.isSafeInteger(value)&&value>0?String(value):'';
export function parsePlatformJson(text) {
  // Platform IDs are often uint64. Never round them into another person's ID.
  return JSON.parse(text,(_key,value,context)=>typeof value==='number'&&Number.isInteger(value)&&!Number.isSafeInteger(value)?context.source:value);
}
function biliFrame(value) {
  const data=value?.LIVE_MULTI_VIDEO_LINK;
  if(!data)return null;
  const template=data.interact_template;
  if([0,2].includes(data.sei_room_status)||[0,2].includes(data.session_status)||template?.show_interact_ui===false)return {platform:'bilibili',participants:[]};
  const layoutId=data.layout_id||template?.layout_id;
  // Current SEI commonly sends only a layout ID, and cells inherit dimensions
  // from default_cell. Unknown future versions need explicit inline geometry.
  const inline=template?.layout_data;
  const layout=inline?.width>0&&inline?.height>0?inline:((template?.layout_version===undefined||template.layout_version===BILI_LAYOUT_VERSION)?BILI_LAYOUTS.find(l=>l.layout_id===layoutId):null);
  if(!layout||!Number.isFinite(layout.width)||!Number.isFinite(layout.height)||layout.width<=0||layout.height<=0||
    !Array.isArray(layout.cells)||layout.cells.length>64||!Array.isArray(data.members)||data.members.length>64)return null;
  const participants=[];
  for(const member of data.members) {
    const cells=layout.cells.filter(cell=>cell.position===member.position);
    if(cells.length!==1)continue;
    if(data.members.filter(other=>other.position===member.position).length!==1)continue;
    const cell={...layout.default_cell,...cells[0]},rect={x:cell.x/layout.width,y:cell.y/layout.height,w:cell.width/layout.width,h:cell.height/layout.height};
    const id=identifier(member.uid_str)||identifier(member.uid);
    if(!validRect(rect)||!id)continue;
    participants.push({...rect,id,name:labelText(member.uname)||labelText(member.display_name)});
  }
  return {platform:'bilibili',participants};
}
function audienceFrame(app) {
  const channel=identifier(app.channel_id),canvas=app.canvas;
  if(!channel)return null;
  const empty={platform:'douyin',channel,version:15,participants:[]};
  // Verified audience floating-seat protocol (ui_layout 7), not PK grids.
  // Its own webpage uses 23.9% right column, 3.4% right padding,
  // 14.9% bottom padding (relative to width), and 13% seats bottom-up.
  if(app.ui_layout!==7||app.interactive_scene!==8||app.hide_micseat===1||
    !canvas||!Number.isFinite(canvas.width)||!Number.isFinite(canvas.height)||
    canvas.width<=0||canvas.height<=0||canvas.width/canvas.height>1||
    !Array.isArray(app.grids)||app.grids.length>7)return empty;
  const bottom=.149*canvas.width/canvas.height,height=.13*(1-bottom),participants=[];
  const focus=app.anchor_interact_info?.layout_type?identifier(app.anchor_interact_info.focus_id):'';
  // Both -1 (legacy) and 6 (promoted audience member) describe the full
  // picture. Count raw declarations so a hidden/invalid main cannot silently
  // turn into an inferred host, or two conflicting mains overlap each other.
  const mainSeats=app.grids.filter(grid=>grid?.p===-1||grid?.p===6);
  for(const grid of app.grids) {
    const linkId=identifier(grid?.uid_str)||identifier(grid?.uid),seat=grid?.p,main=seat===-1||seat===6;
    if(!linkId||!Number.isInteger(seat)||seat< -1||seat>6||grid.visible===0||
      main&&(mainSeats.length!==1||focus&&focus!==linkId)||
      app.grids.filter(other=>other?.p===seat).length!==1||
      app.grids.filter(other=>(identifier(other?.uid_str)||identifier(other?.uid))===linkId).length!==1)continue;
    const rect=main?{x:0,y:0,w:1,h:1}:{x:.761,y:1-bottom-(seat+1)*height,w:.205,h:height};
    // Resolve every explicit main through its exact roster ID. Neither seat
    // number nor the monitored user identifies the current enlarged person.
    if(validRect(rect))participants.push({...rect,linkId,...(main?{main:true}:grid.type===2?{audioOnly:true}:{})});
  }
  // In this verified floating-seat layout the background is the room anchor
  // when no main seat or explicit focus is supplied. Never infer a host over
  // an explicitly identified main picture.
  if(participants.length&&!focus&&app.grids.every(grid=>Number.isInteger(grid?.p)&&grid.p>=0&&grid.p<=5))
    participants.unshift({x:0,y:0,w:1,h:1,linkId:'',owner:true,main:true});
  return {...empty,participants};
}
function radioFrame(app) {
  const unknown={platform:'douyin',participants:[]};
  const channel=identifier(app.channel_id);
  const chorus=app.interactive_scene===CHORUS_SCENE;
  const {width,height}=app.canvas||{};
  const portrait=chorus?Number.isSafeInteger(width)&&width>0&&height===width*16/9:width===360&&height===640;
  if(!/^[1-9]\d{0,19}$/.test(channel)||app.hide_micseat===1||app.hide_micseat===true||app.show_player===true||
    app.game_clip||app.game_full_v2||app.camera_clip||
    !portrait||!Array.isArray(app.grids))return unknown;
  const participants=[],occupied=new Set(),links=new Set();
  for(const grid of app.grids) {
    const position=grid?.p,linkId=identifier(grid?.uid_str);
    const visible=grid?.visible!==0&&grid?.visible!==false,hasVideo=grid?.w>0||grid?.h>0;
    if(hasVideo||grid?.type===1)return unknown;
    if(!chorus){
      if(!Number.isSafeInteger(position)||position<0)return unknown;
      // An explicitly hidden microphone with no identity is an empty slot.
      if(!grid.uid_str&&!grid.uid&&grid.type===2&&!visible)continue;
      if(occupied.has(position))return unknown;
      occupied.add(position);
    }
    if(!linkId||grid.type!==(chorus?0:2)||!visible||links.has(linkId))return unknown;
    links.add(linkId);
    // Chorus SEI identifies active links without numbering the microphones.
    participants.push({linkId,audioOnly:true,...(chorus?{}:{position,...(position===0?{host:true}:{})}),
      ...([0,1].includes(grid.talk)?{speaking:grid.talk===1}:{})});
  }
  participants.sort(chorus?(a,b)=>a.linkId.localeCompare(b.linkId):(a,b)=>a.position-b.position);
  const layoutId=app.ui_layout,seatCount=chorus?undefined:archivedRadioCapacity(layoutId);
  return {platform:'douyin',layout:'douyin-radio',layoutId,channel,version:3,scene:app.interactive_scene,seatCount,participants};
}
function douyinGridParticipants(app,crop,{numberedSeats=false}={}) {
  const participants=[],focus=app.anchor_interact_info?.layout_type?identifier(app.anchor_interact_info.focus_id):'';
  const double=app.ver===2&&!numberedSeats;
  const grids=(double?app.grids.slice(0,1):app.grids).filter(grid=>grid&&typeof grid==='object');
  const positions=numberedSeats?grids.map(({p})=>typeof p==='string'&&/^(?:0|[1-9]\d?)$/.test(p)?Number(p):p):[];
  for(const [index,grid] of grids.entries()) {
    const linkId=identifier(grid.uid_str)||identifier(grid.uid);
    if(!linkId||linkId==='mock_game_uid'||grid.alpha===0)continue;
    const position=positions[index];
    if(numberedSeats&&(!Number.isInteger(position)||position<0||position>=64||grid.visible===0||grid.visible===false||
      positions.indexOf(position)!==positions.lastIndexOf(position)))continue;
    let rect={x:grid.x,y:grid.y,w:grid.w,h:grid.h};
    if(double&&crop) {
      if(![crop.crop_y,crop.crop_h,crop.stride_h].every(Number.isFinite)||crop.stride_h<=0)return null;
      rect={...rect,y:crop.crop_y/crop.stride_h,h:crop.crop_h/crop.stride_h};
    }
    if(validRect(rect)&&grids.filter(other=>(identifier(other.uid_str)||identifier(other.uid))===linkId).length===1)
      participants.push({...rect,linkId,...(focus===linkId||rect.x===0&&rect.y===0&&rect.w===1&&rect.h===1?{main:true}:{}),
        ...(numberedSeats&&grid.type===2?{audioOnly:true}:{}),...(numberedSeats?{position}:{})});
  }
  return participants;
}
function numberedVideoFrame(app,crop) {
  const channel=identifier(app.channel_id);
  const empty={platform:'douyin',channel,participants:[]};
  const {width,height}=app.canvas||{};
  if(!/^[1-9]\d{0,19}$/.test(channel)||!Number.isSafeInteger(width)||width<=0||height*9!==width*16||
    app.game_clip||app.camera_clip||app.hide_micseat===1||app.hide_micseat===true||
    !Array.isArray(app.grids)||app.grids.length>16)return empty;
  // The ten numbered seats are on the full portrait stream. A cropped
  // composition needs a separate verified mapping.
  if(crop&&(crop.crop_x!==0||crop.crop_y!==0||crop.crop_w!==width||crop.crop_h!==height||
    crop.stride_w!==width||crop.stride_h!==height))return empty;
  const grids=app.grids.filter(grid=>grid&&typeof grid==='object');
  const links=grids.map(grid=>identifier(grid.uid_str)||identifier(grid.uid));
  const participants=[];
  for(const [i,grid] of grids.entries()){
    const p=grid.p,linkId=links[i];
    if(!Number.isInteger(p)||p<0||p>=10||!linkId||linkId==='mock_game_uid'||
      ![1,2].includes(grid.type)||grid.visible===0||grid.visible===false||grid.alpha===0||
      grids.some((other,j)=>j!==i&&(other.p===p||links[j]===linkId)))continue;
    // Observed in the 720x1280 recording stream: two 360x480 tiles at
    // y=258, followed by two rows of four 180x160 tiles. p is the seat
    // number. The array can describe those seats in any order.
    const rect=p<2
      ?{x:p/2,y:258/1280,w:1/2,h:480/1280}
      :{x:((p-2)%4)/4,y:(738+160*Math.floor((p-2)/4))/1280,w:1/4,h:160/1280};
    participants.push({...rect,linkId,position:p,...(grid.type===2?{audioOnly:true}:{})});
  }
  participants.sort((a,b)=>a.position-b.position);
  return {platform:'douyin',channel,scene:app.interactive_scene,layoutId:app.ui_layout,version:app.ver,participants};
}

function douyinFrame(value) {
  if(!Object.hasOwn(value||{},'app_data'))return null;
  let app;try{app=typeof value.app_data==='string'?parsePlatformJson(value.app_data):value.app_data;}catch{return null;}
  if(!app)return {platform:'douyin',participants:[]};
  if(app.interactive_scene===DOUYIN_NUMBERED_VIDEO_SCENE&&app.ui_layout===DOUYIN_NUMBERED_VIDEO_LAYOUT&&
    app.ver===DOUYIN_NUMBERED_VIDEO_VERSION)return numberedVideoFrame(app,value.live_crop);
  const radio=app.interactive_scene===RADIO_SCENE ||
    app.interactive_scene===CHORUS_SCENE&&app.event_params?.func_type==='chorus';
  if(radio&&app.ver===3&&app.interactive_scene===app.sub_scene&&validRadioLayoutId(app.ui_layout))return radioFrame(app);
  const videoLinkmic=app.interactive_scene===DOUYIN_VIDEO_LINKMIC_SCENE&&Number.isInteger(app.ui_layout)&&app.ui_layout>0;
  if(!videoLinkmic&&app.ver===15)return audienceFrame(app);
  if(!videoLinkmic&&![2,6].includes(app.ver))return {platform:'douyin',participants:[]};
  if(!Array.isArray(app.grids)||app.grids.length>64)return null;
  const channel=identifier(app.channel_id);
  if(!channel)return null;
  // Game camera composites have a different coordinate transform.
  if(app.game_clip||app.camera_clip||videoLinkmic&&(app.hide_micseat===1||app.hide_micseat===true))return {platform:'douyin',channel,participants:[]};
  // Scene 20 provides normalized video rectangles independently of its SEI
  // version and UI layout. The older editor only recognized PK (2, 6) and
  // the audience floating-seat layout (15).
  const participants=douyinGridParticipants(app,value.live_crop,{numberedSeats:videoLinkmic});
  if(!participants)return null;
  if(videoLinkmic)return {platform:'douyin',channel,scene:DOUYIN_VIDEO_LINKMIC_SCENE,layoutId:app.ui_layout,version:app.ver,participants};
  // The double-link protocol sends the remote tile only. Its own player adds
  // the local anchor on the left. Do so only for the exact half-width layout.
  if(app.ver===2&&participants.length===1&&Math.abs(participants[0].x-.5)<.001&&Math.abs(participants[0].w-.5)<.001)
    participants.unshift({...participants[0],x:0,linkId:'',owner:true});
  return {platform:'douyin',channel,version:app.ver,participants};
}
function decodePayload(type,payload) {
  try {
    if(type===5&&payload.subarray(0,16).toString('ascii')==='LIVE_SEI_CHANNEL')
      return {platform:'bilibili',value:parsePlatformJson(payload.subarray(16).toString('utf8').replace(/\0+$/,''))};
    // Douyin can terminate otherwise valid SEI JSON with NUL bytes. Remove
    // only that suffix; embedded NULs and other malformed data stay invalid.
    if(type===100&&payload[0]===123)return {platform:'douyin',value:parsePlatformJson(payload.toString('utf8').replace(/\0+$/,''))};
  }catch{/* Optional overlays must never interrupt recording on malformed SEI. */}
  return null;
}
export function platformSei(tag,lengthSize=4) {
  const result=[];
  if(tag.length<20||tag[0]!==9||(tag[11]&15)!==7||tag[12]!==1||![1,2,3,4].includes(lengthSize))return result;
  const end=tag.length-4;
  for(let offset=16,nals=0;offset+lengthSize<=end&&nals++<256;) {
    const length=tag.readUIntBE(offset,lengthSize);offset+=lengthSize;
    if(!length||offset+length>end)break;
    const nalu=tag.subarray(offset,offset+length);offset+=length;
    if((nalu[0]&31)!==6||length>MAX_SEI)continue;
    const rbsp=Buffer.allocUnsafe(length);let used=0;
    for(let i=1;i<nalu.length;i++){if(i>=3&&nalu[i]===3&&nalu[i-1]===0&&nalu[i-2]===0&&nalu[i+1]<=3)continue;rbsp[used++]=nalu[i];}
    let cursor=0;
    while(cursor+2<=used) {
      let type=0,size=0;
      while(cursor<used&&rbsp[cursor]===255){type+=255;cursor++;}
      if(cursor>=used)break;type+=rbsp[cursor++];
      while(cursor<used&&rbsp[cursor]===255){size+=255;cursor++;}
      if(cursor>=used)break;size+=rbsp[cursor++];
      if(size>MAX_SEI||cursor+size>used)break;
      const frame=decodePayload(type,rbsp.subarray(cursor,cursor+size));cursor+=size;
      if(frame)result.push(frame);
    }
  }
  return result;
}
export function linkmicFrames(payloads) {
  const frames=[];
  for(const {platform,value}of payloads)try {
    const frame=platform==='bilibili'?biliFrame(value):douyinFrame(value);if(frame)frames.push(frame);
  }catch{/* Optional malformed layout data must not stall the source index. */}
  return frames;
}
export function cameraFrames(payloads) {
  const frames=[];
  for(const {platform,value}of payloads) {
    let layout;
    if(platform==='bilibili')layout=biliCameraLayout(value);
    else {
      layout=douyinCameraLayout(value);
      if(layout===undefined&&value?.app_data)try{layout=douyinCameraLayout(typeof value.app_data==='string'?parsePlatformJson(value.app_data):value.app_data);}catch{}
    }
    if(layout!==undefined)frames.push({platform,layout});
  }
  return frames;
}
