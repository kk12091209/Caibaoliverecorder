import {createHash} from 'node:crypto';
import {safeAvatarUrl} from './linkmic-avatars.js';

const pollMs=5000, lifetimeMs=12000;
const avatarChannel='radio-avatar';

// Requests run independently of the writer. Extend a snapshot only to confirmed
// written media, and never use a result from an old source or a network stall.
export class RadioRosterCapture {
  constructor(store, source, metadata, {resolver,avatars,now=Date.now,signal,syntheticRadioVideo=false}) {
    Object.assign(this,{store,source,resolver,avatars,now,signal,syntheticRadioVideo});
    this.roomId=metadata.roomId;this.anchorId=metadata.ownerId;
    this.verifiedRoom=metadata.radio===true;this.enabled=this.verifiedRoom;this.time=null;this.lastWall=0;
    this.next=0;this.generation=0;this.avatarRequests=new Set();
    if(this.enabled)this.markRadio();
  }
  markRadio(){
    this.store.setting('recording-radio:'+this.source.id,{syntheticRadioVideo:this.syntheticRadioVideo,verifiedRoom:this.verifiedRoom});
  }
  confirmSei(frame){
    if(frame.platform && frame.platform!=='douyin')return;
    // A genuine layout change can disable an ongoing lookup even before the
    // room metadata refreshes. Subtitle-only SEI never enters this callback.
    const radio=frame.layout==='douyin-radio' && frame.channel===this.roomId;
    if(this.enabled===radio)return;
    this.enabled=radio;this.generation++;
    if(radio){
      this.next=0;
      try {this.markRadio();}catch(error){this.store.diagnostics?.record('电台连麦名单',error,{level:'警告'});}
    }else this.current=null;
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
        this.extend(this.time);this.current=null;this.generation++;
      }
      this.time=time;this.lastWall=wall;
      if(!this.enabled || this.signal.aborted)return;
      if(this.current){
        const end=Math.min(time,this.current.validUntil);
        if(wall-this.current.confirmed>lifetimeMs)this.current=null;
        else if(end-this.current.end>=1)this.extend(end);
        if(this.current && time>this.current.validUntil){this.extend(end);this.current=null;}
      }
      if(!this.pending && wall>=this.next && this.resolver?.radioRoster){
        this.next=wall+pollMs;
        this.pending=this.refresh(this.generation).catch(()=>{}).finally(()=>{this.pending=null;});
      }
    }catch(error){
      this.closed=true;
      this.store.diagnostics?.record('电台连麦名单',error,{level:'警告'});
    }
  }
  async refresh(generation){
    const signal=AbortSignal.any([this.signal,AbortSignal.timeout(4500)]);
    const snapshot=await this.resolver.radioRoster({roomId:this.roomId,anchorId:this.anchorId,signal});
    if(signal.aborted||this.closed||generation!==this.generation||this.now()-this.lastWall>3500||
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
    const value=JSON.stringify({channel:snapshot.channel,seatCount:snapshot.seatCount,participants});
    const time=this.time,wall=this.now();
    this.store.transaction(()=>{
      if(this.current)this.extend(Math.min(time,this.current.validUntil));
      if(!this.current || value!==this.current.value){
        this.store.run('INSERT OR REPLACE INTO radio_rosters(source,time,end,data) VALUES(?,?,?,?)',this.source.id,time,time,value);
        this.current={start:time,end:time,value};
      }
      this.current.confirmed=wall;this.current.validUntil=time+lifetimeMs/1000;
      for(const person of portraits)this.store.run('INSERT OR IGNORE INTO linkmic_people(source,channel,link_id,id,name) VALUES(?,?,?,?,?)',this.source.id,avatarChannel,person.linkId,person.id,'');
    });
    for(const person of portraits){
      const key=person.linkId;
      if(this.avatarRequests.size>=2)break;
      if(this.avatarRequests.has(key)||this.store.get('SELECT avatar FROM linkmic_people WHERE source=? AND channel=? AND link_id=?',this.source.id,avatarChannel,key)?.avatar)continue;
      this.avatarRequests.add(key);
      this.avatars.capture(this.source,avatarChannel,person,this.signal).catch(()=>{}).finally(()=>this.avatarRequests.delete(key));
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
export function mergeRadioTimeline(sei,rosters,source,{syntheticRadioVideo=false,verifiedRoom=false}={},previousLayout){
  const bounds=[...new Set([...sei,...rosters].flatMap(e=>[e.time,e.end]))].sort((a,b)=>a-b);
  const result=[];let i=0,j=0,allowFallback=verifiedRoom&&(!previousLayout||previousLayout.layout==='douyin-radio'&&previousLayout.participants?.length>0);
  for(let k=0;k+1<bounds.length;k++){
    const time=bounds[k],end=bounds[k+1];
    while(i<sei.length&&sei[i].end<=time)i++;
    while(j<rosters.length&&rosters[j].end<=time)j++;
    const layout=sei[i]?.time<=time?sei[i]:null;
    const roster=rosters[j]?.time<=time?rosters[j]:null;
    if(layout)allowFallback=verifiedRoom && layout.layout==='douyin-radio' && layout.participants.length>0;
    if(!layout && (!roster||!allowFallback))continue;
    if(layout?.layout!=='douyin-radio' && layout){result.push({...layout,time,end});continue;}
    const base=layout||roster;
    let participants=base.participants;
    if(layout && roster && layout.channel===roster.channel){
      const names=new Map(roster.participants.filter(p=>p.linkId && !p.empty).map(p=>[p.linkId,p]));
      participants=participants.map(seat=>{
        const person=names.get(seat.linkId);
        if(!person)return seat;
        const {id,name,owner,muted,avatar,avatarUrl}=person;
        return {...seat,id,name,owner,muted,avatar,avatarUrl};
      });
    }
    const {channel,...event}=base;
    result.push({...event,source,time,end,mode:'radio',syntheticRadioVideo,participants});
  }
  return result;
}
