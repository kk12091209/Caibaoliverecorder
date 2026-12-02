import {createHash} from 'node:crypto';
import {safeAvatarUrl} from './linkmic-avatars.js';
import {archivedRadioCapacity, CHORUS_SCENE, LEGACY_RADIO_LAYOUT, RADIO_SCENE} from '../shared/radio-layout.js';

const pollMs=5000, earlyPollMs=1200, lifetimeMs=12000;
const avatarChannel='radio-avatar';

// Requests run independently of the writer. Extend a snapshot only to confirmed
// written media, and never use a result from an old source or a network stall.
export class RadioRosterCapture {
  constructor(store, source, metadata, {resolver,avatars,now=Date.now,signal,syntheticRadioVideo=false}) {
    Object.assign(this,{store,source,resolver,avatars,now,signal,syntheticRadioVideo});
    this.roomId=metadata.roomId;this.anchorId=metadata.ownerId;
    this.verifiedRoom=metadata.radio===true;this.enabled=this.verifiedRoom;this.time=null;this.lastWall=0;
    this.next=0;this.lastRequest=-Infinity;this.generation=0;this.avatarRequests=new Set();this.portraits=[];
    this.links=new Set();this.identifiedLinks=new Set();
    if(this.enabled)this.markRadio();
  }
  markRadio(){
    this.store.setting('recording-radio:'+this.source.id,{syntheticRadioVideo:this.syntheticRadioVideo,verifiedRoom:this.verifiedRoom});
  }
  confirmSei(frame,time){
    if(frame.platform && frame.platform!=='douyin')return;
    if(Number.isFinite(time)){
      if(time<this.lastSeiTime)return;
      this.lastSeiTime=time;
    }
    // A genuine layout change can disable an ongoing lookup even before the
    // room metadata refreshes. Subtitle-only SEI never enters this callback.
    const radio=frame.layout==='douyin-radio' && frame.channel===this.roomId;
    const layoutId=radio?(frame.layoutId??LEGACY_RADIO_LAYOUT):undefined;
    const scene=radio?(frame.scene??RADIO_SCENE):undefined;
    const changed=this.enabled!==radio||this.layoutId!==layoutId||this.scene!==scene;
    if(changed){
      this.enabled=radio;this.layoutId=layoutId;this.scene=scene;this.generation++;
      if(!radio||this.current?.layoutId!==layoutId||this.current?.scene!==scene){
        this.current=null;this.portraits=[];this.identifiedLinks.clear();
      }
      if(radio){
        this.next=Math.max(0,this.lastRequest+earlyPollMs);
        try {this.markRadio();}catch(error){this.store.diagnostics?.record('电台连麦名单',error,{level:'警告'});}
      }
    }
    const links=new Set(radio?frame.participants?.map(person=>person.linkId):[]);
    if(!changed&&[...links].some(id=>!this.links.has(id)&&!this.identifiedLinks.has(id)))
      this.next=Math.min(this.next,Math.max(this.now(),this.lastRequest+earlyPollMs));
    this.links=links;
  }
  extend(time){
    if(this.current && time>this.current.end){
      this.store.run('UPDATE radio_rosters SET end=? WHERE source=? AND time=?',time,this.source.id,this.current.start);
      this.current.end=time;
    }
  }
  advance(time){
    if(this.closed || !Number.isFinite(time) || this.time!==null && time<=this.time)return;
    const wall=this.now();
    try{
      if(this.time!==null && (wall-this.lastWall>lifetimeMs || time-this.time>lifetimeMs/1000)){
        this.extend(this.time);this.current=null;this.portraits=[];this.identifiedLinks.clear();this.generation++;
      }
      this.time=time;this.lastWall=wall;
      if(!this.enabled || this.signal.aborted)return;
      if(this.current){
        const end=Math.min(time,this.current.validUntil);
        if(wall-this.current.confirmed>lifetimeMs){this.current=null;this.identifiedLinks.clear();}
        else if(end-this.current.end>=1)this.extend(end);
        if(this.current && time>this.current.validUntil){this.extend(end);this.current=null;this.identifiedLinks.clear();}
      }
      if(!this.pending && wall>=this.next && this.resolver?.radioRoster){
        this.lastRequest=wall;this.next=wall+pollMs;
        this.pending=this.refresh(this.generation).catch(()=>{}).finally(()=>{this.pending=null;});
      }
    }catch(error){
      this.closed=true;
      this.store.diagnostics?.record('电台连麦名单',error,{level:'警告'});
    }
  }
  async refresh(generation){
    const signal=AbortSignal.any([this.signal,AbortSignal.timeout(4500)]);
    const snapshot=await this.resolver.radioRoster({roomId:this.roomId,anchorId:this.anchorId,layoutId:this.layoutId,scene:this.scene,signal});
    const layoutId=snapshot?.layoutId??LEGACY_RADIO_LAYOUT,scene=snapshot?.scene??RADIO_SCENE;
    if(signal.aborted||this.closed||generation!==this.generation||this.now()-this.lastWall>3500||
      (this.layoutId!==undefined&&layoutId!==this.layoutId)||
      (this.scene??RADIO_SCENE)!==scene||
      snapshot?.channel!==this.roomId||!Array.isArray(snapshot.participants)||!this.store.session(this.source.session))return;
    const portraits=[],participants=snapshot.participants.map(person=>{
      if(person.empty)return {position:person.position,empty:true};
      const {id,linkId,name,position,owner,host,muted}=person;
      const seat={id,linkId,name,position,owner,host,muted,audioOnly:true};
      const url=safeAvatarUrl(person.avatarUrl);
      if(id&&url){
        // CDN signatures can rotate while a picture stays the same. Persist a
        // digest scoped to this exact person and image, never the signed URL.
        const u=new URL(url);
        seat.portraitKey=createHash('sha256').update(JSON.stringify([id,u.origin,u.pathname])).digest('hex');
        portraits.push({id,linkId:seat.portraitKey,name:'',avatarUrl:url});
      }
      return seat;
    });
    const value=JSON.stringify({channel:snapshot.channel,layoutId,scene,seatCount:snapshot.seatCount,participants});
    const time=this.time,wall=this.now();
    this.store.transaction(()=>{
      if(this.current)this.extend(Math.min(time,this.current.validUntil));
      if(!this.current || value!==this.current.value){
        this.store.run('INSERT OR REPLACE INTO radio_rosters(source,time,end,data) VALUES(?,?,?,?)',this.source.id,time,time,value);
        this.current={start:time,end:time,value,layoutId,scene};
      }
      this.current.confirmed=wall;this.current.validUntil=time+lifetimeMs/1000;
      for(const person of portraits)this.store.run('INSERT OR IGNORE INTO linkmic_people(source,channel,link_id,id,name) VALUES(?,?,?,?,?)',this.source.id,avatarChannel,person.linkId,person.id,'');
    });
    this.portraits=portraits;
    this.identifiedLinks=new Set(participants.filter(person=>person.linkId).map(person=>person.linkId));
    if([...this.links].every(id=>this.identifiedLinks.has(id)))this.next=this.lastRequest+pollMs;
    this.fillPortraits();
  }
  fillPortraits(){
    while(!this.closed&&!this.signal.aborted&&this.enabled&&this.portraits.length&&this.avatarRequests.size<4){
      const person=this.portraits.shift();
      const key=person.linkId;
      if(this.avatarRequests.has(key)||this.store.get('SELECT avatar FROM linkmic_people WHERE source=? AND channel=? AND link_id=?',this.source.id,avatarChannel,key)?.avatar)continue;
      this.avatarRequests.add(key);
      this.avatars.capture(this.source,avatarChannel,person,this.signal).catch(()=>{}).finally(()=>{
        this.avatarRequests.delete(key);
        this.fillPortraits();
      }).catch(()=>{});
    }
  }
  close(){
    if(this.closed)return;
    this.closed=true;this.generation++;
    if(this.current&&this.time!==null&&this.now()-this.current.confirmed<=lifetimeMs)
      this.extend(Math.min(this.time,this.current.validUntil));
  }
}

export function radioParticipants(frame, source, session, people){
  return frame.participants.map(({portraitKey,avatarUrl:remote,avatar:unverified,...person})=>{
    const p=portraitKey && people.get(source+':'+avatarChannel+':'+portraitKey);
    return p?.id===person.id && p?.avatar ? {...person,avatar:p.avatar,avatarUrl:`/api/sessions/${session}/linkmic-avatars/${source}/${p.avatar}.png`} : person;
  });
}

// Split only at actual observations. A verified SEI layout or clear supersedes
// a polled roster. Names and microphone state require a contemporaneous match.
export function mergeRadioTimeline(sei,rosters,source,{syntheticRadioVideo=false,verifiedRoom=false,expectedRoom}={},previousLayout){
  const bounds=[...new Set([...sei,...rosters].flatMap(e=>[e.time,e.end]))].sort((a,b)=>a-b);
  const result=[];let i=0,j=0,allowFallback=verifiedRoom&&(!previousLayout||previousLayout.layout==='douyin-radio'&&previousLayout.participants?.length>0);
  let lastLayoutId=previousLayout?.layout==='douyin-radio'?(previousLayout.layoutId??LEGACY_RADIO_LAYOUT):undefined;
  for(let k=0;k+1<bounds.length;k++){
    const time=bounds[k],end=bounds[k+1];
    while(i<sei.length&&sei[i].end<=time)i++;
    while(j<rosters.length&&rosters[j].end<=time)j++;
    const layout=sei[i]?.time<=time?sei[i]:null;
    const roster=rosters[j]?.time<=time?rosters[j]:null;
    if(layout){
      allowFallback=verifiedRoom && layout.layout==='douyin-radio' && layout.scene!==CHORUS_SCENE && layout.participants.length>0;
      lastLayoutId=layout.layout==='douyin-radio'?(layout.layoutId??LEGACY_RADIO_LAYOUT):undefined;
    }
    const rosterLayoutId=roster?.layoutId??LEGACY_RADIO_LAYOUT;
    if(!layout && (!roster||!allowFallback||roster.scene===CHORUS_SCENE||!archivedRadioCapacity(rosterLayoutId)||
      (lastLayoutId!==undefined&&lastLayoutId!==rosterLayoutId)))continue;
    if(layout?.layout!=='douyin-radio' && layout){result.push({...layout,time,end});continue;}
    const base=layout||roster;
    const layoutId=base.layoutId??LEGACY_RADIO_LAYOUT;
    const scene=base.scene??RADIO_SCENE,chorus=scene===CHORUS_SCENE;
    const canUseRoster=layout&&roster&&layout.channel===roster.channel&&layoutId===rosterLayoutId&&
      scene===(roster.scene??RADIO_SCENE)&&
      Number.isSafeInteger(roster.seatCount)&&roster.seatCount>=1;
    if(chorus){
      if(expectedRoom&&layout.channel!==expectedRoom)continue;
      const links=new Map(layout.participants.map(person=>[person.linkId,person]));
      if(!links.size&&!canUseRoster)continue;
      const participants=(canUseRoster?roster.participants:[]).flatMap(person=>{
        const active=links.get(person.linkId);
        if(!active)return [];
        links.delete(person.linkId);
        return [{...person,speaking:active.speaking}];
      });
      // The stream confirms who's on mic even before the seat list arrives.
      // Show a silhouette without borrowing a name, avatar or numbered place.
      participants.push(...links.values());
      const speaker=layout.radioSubtitle&&participants.find(person=>person.linkId===layout.radioSubtitle.linkId);
      const radioSubtitle=Number.isSafeInteger(speaker?.position)?{...layout.radioSubtitle,position:speaker.position}:undefined;
      const seatCount=canUseRoster?roster.seatCount:Math.max(1,participants.length-1);
      result.push({...layout,source,time,end,seatCount,mode:'radio',syntheticRadioVideo,participants,radioSubtitle});
      continue;
    }
    // A new layout ID needs matching evidence from both the same-room stream
    // and roster. A stale or incompatible roster cannot replace native video.
    const archived=archivedRadioCapacity(layoutId);
    const names=canUseRoster?new Map(roster.participants.filter(p=>p.linkId&&!p.empty).map(p=>[p.linkId,p])):null;
    if(layout&&!archived&&(!names||!layout.participants.some(seat=>names.get(seat.linkId)?.position===seat.position)))continue;
    const seatCount=canUseRoster?roster.seatCount:base.seatCount;
    let participants=base.participants;
    if(names){
      participants=participants.map(seat=>{
        const person=names.get(seat.linkId);
        if(!person)return seat;
        const {id,name,owner,muted,avatar,avatarUrl}=person;
        return {...seat,id,name,owner,muted,avatar,avatarUrl};
      });
    }
    const {channel,...event}=base;
    result.push({...event,source,time,end,seatCount,mode:'radio',syntheticRadioVideo,participants});
  }
  return result;
}
