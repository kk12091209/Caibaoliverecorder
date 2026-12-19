import fs from 'node:fs/promises';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { platformSei, linkmicFrames, cameraFrames, DOUYIN_NUMBERED_VIDEO_LAYOUT, DOUYIN_NUMBERED_VIDEO_SCENE, DOUYIN_NUMBERED_VIDEO_VERSION, DOUYIN_VIDEO_LINKMIC_SCENE } from './linkmic-sei.js';
import { cameraLayout } from '../shared/recording-style.js';
import { LinkmicAvatars } from './linkmic-avatars.js';

import {withRadioSubtitles} from './radio-subtitles.js';
import {RadioRosterCapture,radioParticipants,mergeRadioTimeline} from './radio-roster.js';
import {RADIO_MOTION_SECONDS,withRadioMotion} from './radio-motion.js';
import {installLinkmicStaging,recordTimeline,renewLiveTimeline,publishLinkmicTimeline} from './linkmic-timeline.js';

export const LINKMIC_INDEX_VERSION=17;
const batchBytes=20*1024*1024;
const stamp=tag=>tag.readUIntBE(4,3)+tag[7]*16777216;
const freshProgress=staging=>({version:LINKMIC_INDEX_VERSION,pos:13,seq:0,lengthSize:4,mode:'original',staging});
const numberedVideo=frame=>frame.scene===DOUYIN_NUMBERED_VIDEO_SCENE&&
  frame.layoutId===DOUYIN_NUMBERED_VIDEO_LAYOUT&&frame.version===DOUYIN_NUMBERED_VIDEO_VERSION;
const videoSeats=frame=>numberedVideo(frame)||frame.scene===DOUYIN_VIDEO_LINKMIC_SCENE;
const seatKey=(source,channel,linkId)=>`${source}:${channel}:${linkId}`;
const avatarBatchLimit=12;

async function readOriginal(source,progress) {
  let file;
  try {
    file=await fs.open(source.path,'r');
    const stat=await file.stat({bigint:true}),size=Number(stat.size);
    if(!stat.isFile()||size<Math.max(13,progress.pos,source.pos||0)||size===13&&source.duration>0)return null;
    const identity=`${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
    if(progress.identity&&progress.identity!==identity)return null;
    if(progress.pos===13){
      const header=Buffer.alloc(13);
      const {bytesRead}=await file.read(header,0,13,0);
      if(bytesRead!==13||header.toString('ascii',0,3)!=='FLV'||header.readUInt32BE(5)!==9)return null;
    }
    const bytes=Buffer.alloc(Math.min(batchBytes,size-progress.pos));
    const {bytesRead}=await file.read(bytes,0,bytes.length,progress.pos);
    if(bytesRead!==bytes.length)return null;
    progress.identity=identity;
    return {bytes,more:progress.pos+bytesRead<size};
  }catch(error){if(!['ENOENT','ENOTDIR','EACCES','EPERM','ENODEV','ESTALE','EIO'].includes(error.code))throw error;return null;}
  finally{await file?.close();}
}

async function readChunk(store,source,progress) {
  const header=JSON.parse(source.header||'{}');
  if(header.video){const tag=Buffer.from(header.video,'base64');if(tag.length>20)progress.lengthSize=(tag[20]&3)+1;}
  const chunk=store.get('SELECT * FROM chunks WHERE source=? AND seq>=? ORDER BY seq LIMIT 1',source.id,progress.seq);
  if(!chunk)return progress.seq?{bytes:Buffer.alloc(0),more:false}:null;
  if(chunk.seq!==progress.seq)return null;
  try{
    const bytes=await fs.readFile(chunk.path);
    if(!bytes.length||bytes.length!==chunk.bytes)return null;
    return {bytes,more:true,seq:chunk.seq+1};
  }catch(error){if(!['ENOENT','ENOTDIR','EACCES','EPERM','ENODEV','ESTALE','EIO'].includes(error.code))throw error;return null;}
}

function observeTags(bytes,source,progress,roomId) {
  const samples=[];
  let consumed=0,decodeTime=progress.decodeTime;
  while(consumed+15<=bytes.length) {
    const length=bytes.readUIntBE(consumed+1,3)+15;
    if(length>16*1024*1024||consumed+length>bytes.length)break;
    const tag=bytes.subarray(consumed,consumed+length);
    if(tag.readUInt32BE(length-4)!==length-4)break;
    consumed+=length;
    if(tag[0]!==9||tag.length<20)continue;
    if(tag[12]===0&&tag.length>20){progress.lengthSize=(tag[20]&3)+1;continue;}
    const decoded=stamp(tag);
    decodeTime=Math.max(decodeTime??source.start,source.start+decoded/1000);
    const time=source.start+Math.max(0,decoded+tag.readIntBE(13,3))/1000;
    for(const payload of platformSei(tag,progress.lengthSize)){
      const [frame]=linkmicFrames([payload]),[camera]=cameraFrames([payload]);
      const value=payload.value;
      const speech=roomId&&payload.platform==='douyin'&&(frame||value?.audio_subtitle||Object.hasOwn(value||{},'app_data'))
        ?{...(Object.hasOwn(value||{},'app_data')?{app_data:null}:{}),...(value?.audio_subtitle?{audio_subtitle:value.audio_subtitle}:{})}:undefined;
      if(frame||camera||speech)samples.push({time,frame,camera,speech});
    }
  }
  progress.decodeTime=decodeTime;
  return {samples,consumed};
}

async function readBatch(store,source,progress,roomId) {
  const fromChunks=progress.mode==='chunks';
  const data=fromChunks?await readChunk(store,source,progress):await readOriginal(source,progress);
  if(!data)return null;
  const {samples,consumed}=observeTags(data.bytes,source,progress,roomId);
  const whole=consumed===data.bytes.length;
  // Chunk boundaries must always fall between tags. At the end of a sealed
  // original, a partial tag likewise cannot prove the index is complete.
  if(!whole&&(fromChunks||(data.more?consumed===0:source.closed===2)))return null;
  if(fromChunks)progress.seq=data.seq??progress.seq;
  else progress.pos+=consumed;
  return {samples,more:data.more,atEnd:whole&&!data.more,advancing:fromChunks?data.seq!==undefined:consumed>0};
}

export class LinkmicIndex {
  constructor(store,{resolver,ffmpeg,avatars}={}) {
    this.store=store;this.resolver=resolver;this.requested=new Map();this.pending=new Map();this.refreshes=new Map();this.retry=new Map();this.historyCursor=0;this.closed=false;this.abort=new AbortController();
    this.avatars=avatars||new LinkmicAvatars(store,{ffmpeg});
    this.radioCaptures=new Map();
    this.peopleContexts=new Map();
  }
  watchRadio(source,metadata,options){
    if(this.closed || !metadata.roomId || !metadata.ownerId)return null;
    try{
      const capture=new RadioRosterCapture(this.store,source,metadata,{...options,signal:AbortSignal.any([this.abort.signal,options.signal]),resolver:this.resolver,avatars:this.avatars});
      this.radioCaptures.set(source.id,capture);
      return capture;
    }catch(error){this.store.diagnostics?.record('电台连麦名单',error,{level:'警告'});return null;}
  }
  finishRadio(id){
    const capture=this.radioCaptures.get(id);
    this.radioCaptures.delete(id);
    try{capture?.close();}catch(error){this.store.diagnostics?.record('电台连麦名单',error,{level:'警告'});}
  }
  request(id){
    const cursor=this.requested.get(id)||'';this.requested.delete(id);this.requested.set(id,cursor);
    if(this.requested.size>16)this.requested.delete(this.requested.keys().next().value);
  }
  nextHistoricalSource() {
    if (!this.requested.size) return;
    const sessions = [...this.requested.keys()], session = sessions[this.historyCursor++ % sessions.length];
    const after = this.requested.get(session);
    const next = id => this.store.get(`SELECT s.* FROM sources s WHERE s.session=? AND s.closed=2 AND s.error='' AND s.id>?
      AND EXISTS (SELECT 1 FROM sessions WHERE id=s.session AND deleted_at='') ORDER BY s.id LIMIT 1`,session,id);
    const source = next(after) || (after && next(''));
    this.requested.set(session, source?.id || '');
    return source;
  }
  async tick(sources) {
    const active=new Set(sources.filter(s=>s.closed===0).map(s=>s.id));
    for(const id of this.retry.keys())if(!active.has(id))this.retry.delete(id);
    for(const id of this.peopleContexts.keys())if(!active.has(id))this.clearPeopleContext(id);
    // Keep current recordings prompt and rotate one old source per tick so
    // selecting a long archive cannot monopolize the ingestion loop.
    const history=this.nextHistoricalSource();
    const selected=history && !sources.some(source=>source.id===history.id)?[...sources, history]:sources;
    for(const source of selected){
      if(this.closed)break;
      await this.scan(source).catch(error=>this.store.diagnostics?.record('连麦名牌索引',error,{level:'警告'}));
    }
  }
  async ensure(id) {
    this.request(id);
    for(const source of this.store.sources(id)) {
      const failedModes=new Set();
      while(!this.closed){
        const {more,failedMode}=await this.scan(source,failedModes);
        if(failedMode)failedModes.add(failedMode);
        if(!more)break;
        await yieldTurn();
      }
    }
  }
  scan(source,failedModes=new Set()) {
    if(this.pending.has(source.id))return this.pending.get(source.id);
    const operation=this.read(source,failedModes).finally(()=>this.pending.delete(source.id));
    this.pending.set(source.id,operation);return operation;
  }
  async read(source,failedModes) {
    if(this.closed||!this.store.session(source.session))return {more:false};
    const key='linkmic-index:'+source.id,old=this.store.setting(key);
    const current=old?.version===LINKMIC_INDEX_VERSION;
    if(current&&old.complete&&source.closed===2)return {more:false};
    const rebuild=current&&old.rebuild&&source.closed===2;
    let progress=current&&!rebuild?old:freshProgress(!!old||source.closed===2);
    const origin=this.store.setting('douyin-session:'+source.session);
    const roomId=origin?.platform==='douyin' && (this.store.setting('linkmic-owner:'+source.id)?.roomId || origin.roomId);
    if(progress.sorting)return {more:this.sortHistory(source,key,progress,roomId)};

    let data=await readBatch(this.store,source,progress,roomId),reset=!current||rebuild,failedMode;
    if(!data){
      failedMode=progress.mode;
      const alternate=failedMode==='original'?'chunks':'original';
      if(failedModes.has(alternate))return {more:false};
      progress=freshProgress(true);
      if(alternate==='chunks')Object.assign(progress,{mode:alternate,pos:0});
      data=await readBatch(this.store,source,progress,roomId);reset=true;
    }
    if(!data||this.closed||!this.store.session(source.session))return {more:false};

    const {samples,more,atEnd,advancing}=data;
    const complete=source.closed===2&&atEnd;
    if(!advancing&&!(atEnd&&progress.staging)&&!complete)return {more:false};

    if(progress.staging) {
      if(!this.stagingReady){installLinkmicStaging(this.store);this.stagingReady=true;}
      this.store.transaction(()=>{
        if(reset){
          this.store.run('DELETE FROM linkmic_observations WHERE source=?',source.id);
          this.store.run('DELETE FROM linkmic_intervals_pending WHERE source=?',source.id);
        }
        for(const sample of samples){
          progress.sequence=(progress.sequence||0)+1;
          this.store.run('INSERT INTO linkmic_observations VALUES(?,?,?,?)',source.id,sample.time,progress.sequence,JSON.stringify(sample));
        }
        if(atEnd){progress.sorting=true;progress.sealed=complete;}
        this.store.setting(key,progress);
      });
    }else{
      this.store.transaction(()=>{
        renewLiveTimeline(this.store,source.id,progress,samples,progress.decodeTime,roomId,complete);
        if(complete&&!progress.rebuild)progress.complete=true;
        this.store.setting(key,progress);
      });
    }
    if(source.closed===0){
      const frames=samples.filter(sample=>sample.frame?.platform==='douyin').sort((a,b)=>a.time-b.time);
      for(const sample of frames)this.radioCaptures.get(source.id)?.confirmSei(sample.frame,sample.time);
      const newest=frames.at(-1);
      if(newest)this.refreshPeople(source,newest.frame,newest.time);
    }
    return {more:advancing&&more||!!progress.sorting||complete&&!!progress.rebuild,failedMode};
  }
  sortHistory(source,key,progress,roomId) {
    const rows=this.store.all('SELECT * FROM linkmic_observations WHERE source=? ORDER BY time,sequence LIMIT 256',source.id);
    this.store.transaction(()=>{
      recordTimeline(this.store,source.id,progress.timeline??={},rows.map(row=>JSON.parse(row.data)),roomId,true);
      if(rows.length)progress.settledThrough=rows.at(-1).time;
      for(const row of rows)this.store.run('DELETE FROM linkmic_observations WHERE source=? AND time=? AND sequence=?',source.id,row.time,row.sequence);
      if(rows.length<256){
        publishLinkmicTimeline(this.store,source.id);
        const next={...freshProgress(false),mode:progress.mode,pos:progress.pos,seq:progress.seq,
          lengthSize:progress.lengthSize,identity:progress.identity,complete:progress.sealed};
        if(!next.complete)Object.assign(next,{timeline:progress.timeline,settledThrough:progress.settledThrough,decodeTime:progress.decodeTime});
        this.store.setting(key,next);
      }else this.store.setting(key,progress);
    });
    return rows.length===256;
  }
  clearPeopleContext(id) {
    this.peopleContexts.get(id)?.controller.abort();
    this.peopleContexts.delete(id);
  }
  refreshPeople(source,frame,time) {
    if(this.closed||source.closed!==0||!this.resolver?.linkmic)return;
    const id=source.id,owner=this.store.setting('linkmic-owner:'+id);
    if(!owner?.roomId||!owner.id||!frame.channel||frame.layout==='douyin-radio'||!frame.participants.length){
      this.clearPeopleContext(id);
      return;
    }
    const key=JSON.stringify([owner.roomId,owner.id,frame.channel,frame.scene,frame.layoutId,frame.version]);
    let context=this.peopleContexts.get(id);
    if(context?.key!==key){
      this.clearPeopleContext(id);
      context={key,owner,controller:new AbortController(),offset:0};
      this.peopleContexts.set(id,context);
    }
    // This snapshot must advance even while a roster request is in flight.
    context.seats=new Map(frame.participants.filter(seat=>seat.linkId).map(seat=>[seat.linkId,seat]));
    context.time=time;
    if(this.refreshes.has(id)||(this.retry.get(id)||0)>Date.now())return;
    this.retry.set(id,Date.now()+15000);
    const signal=AbortSignal.any([this.abort.signal,context.controller.signal]);
    const operation=this.collectPeople(source,frame,context,signal)
      .catch(()=>{/* A roster or image outage must not stop video. */})
      .finally(()=>this.refreshes.delete(id));
    this.refreshes.set(id,operation);
  }
  async collectPeople(source,frame,context,signal) {
    const {channel,version,scene,layoutId}=frame;
    const {roomId,id:anchorId}=context.owner;
    const people=await this.resolver.linkmic({roomId,anchorId,channel,version,scene,layoutId,signal});
    if(signal.aborted||!this.store.session(source.session))return;
    const owner=this.store.setting('linkmic-owner:'+source.id);
    if(owner?.roomId!==roomId||owner.id!==anchorId||this.store.get('SELECT closed FROM sources WHERE id=?',source.id)?.closed!==0)return;

    const prefetch=videoSeats(frame),seats=context.seats;
    const roster=people.filter(person=>seats.has(person.linkId));
    const byLink=Map.groupBy(roster,person=>person.linkId);
    const accepted=[];
    this.store.transaction(()=>{
      for(const [linkId,entries] of byLink){
        const args=[source.id,channel,linkId];
        if(this.store.get('SELECT 1 FROM linkmic_identity_conflicts WHERE source=? AND channel=? AND link_id=?',...args))continue;
        const previous=this.store.get('SELECT id FROM linkmic_people WHERE source=? AND channel=? AND link_id=?',...args);
        const person=entries[0];
        if(entries.some(entry=>entry.id!==person.id)||previous&&previous.id!==person.id) {
          // A link ID is the only identity in the video. Preserve confirmed
          // history and fall back to the seat label from the ambiguous point.
          this.store.run('INSERT OR IGNORE INTO linkmic_identity_conflicts VALUES(?,?,?,?)',...args,context.time);
          continue;
        }
        this.store.run(`INSERT INTO linkmic_people(source,channel,link_id,id,name) VALUES(?,?,?,?,?)
          ON CONFLICT(source,channel,link_id) DO UPDATE SET name=excluded.name`,...args,person.id,person.name);
        if(person.avatarUrl&&(prefetch||seats.get(linkId).audioOnly))accepted.push(person);
      }
    });
    const voice=accepted.filter(person=>seats.get(person.linkId).audioOnly);
    const cameras=accepted.filter(person=>!seats.get(person.linkId).audioOnly);
    const rotate=entries=>{
      if(!entries.length)return entries;
      const offset=context.offset%entries.length;
      return entries.slice(offset).concat(entries.slice(0,offset));
    };
    const candidates=rotate(voice).concat(rotate(cameras)).slice(0,avatarBatchLimit);
    // Prioritize voice seats, and allow a later refresh to cover more cameras.
    context.offset+=Math.max(1,avatarBatchLimit-Math.min(voice.length,avatarBatchLimit-1));
    const budget=AbortSignal.any([signal,AbortSignal.timeout(12000)]);
    const concurrency=prefetch?2:1;
    for(let start=0;start<candidates.length&&!budget.aborted;start+=concurrency) {
      await Promise.all(candidates.slice(start,start+concurrency).map(person=>
        this.avatars.capture(source,channel,person,budget).catch(()=>{})));
    }
  }
  events(id,from=0,to=Infinity) {
    const scanFrom=Math.max(0,from-RADIO_MOTION_SECONDS-.04);
    const sources=new Map(this.store.sources(id).map(source=>[source.id,source]));
    const people=new Map(this.store.all('SELECT p.* FROM linkmic_people p JOIN sources s ON s.id=p.source WHERE s.session=?',id).map(p=>[seatKey(p.source,p.channel,p.link_id),p]));
    const conflicts=new Map(this.store.all('SELECT c.* FROM linkmic_identity_conflicts c JOIN sources s ON s.id=c.source WHERE s.session=? AND c.time<?',id,to)
      .map(c=>[seatKey(c.source,c.channel,c.link_id),c.time]));
    const sei=this.store.all('SELECT f.* FROM linkmic_frames f JOIN sources s ON s.id=f.source WHERE s.session=? AND f.time<? AND f.end>? ORDER BY f.time',id,to,scanFrom).flatMap(row=>{
      const source=sources.get(row.source),frame=JSON.parse(row.data),owner=this.store.setting('linkmic-owner:'+row.source);
      const end=Math.min(row.end,source.start+source.duration);
      if(frame.layout==='douyin-radio')return {source:row.source,time:row.time,end,layout:frame.layout,layoutId:frame.layoutId,scene:frame.scene,
        channel:frame.channel,seatCount:frame.seatCount,participants:frame.participants};
      const keyFor=person=>seatKey(row.source,frame.channel,person.linkId);
      const eventAt=(time,end)=>{
        const participants=frame.participants.map(person=>{
          const key=keyFor(person),found=time<(conflicts.get(key)??Infinity)?people.get(key):undefined;
          const identity=person.owner&&owner?{id:owner.id,name:owner.name}:found?{id:found.id,name:found.name,...(found.avatar?{avatar:found.avatar,avatarUrl:`/api/sessions/${id}/linkmic-avatars/${row.source}/${found.avatar}.png`}:{})}:{};
          const isOwner=frame.platform==='douyin'&&owner?.id&&identity.id===owner.id;
          const numberedSeat=videoSeats(frame)&&Number.isInteger(person.position)&&person.position>=0&&!!person.linkId;
          const leftAligned=frame.platform==='douyin'&&(numberedSeat||person.main||person.owner||isOwner);
          return {...person,...identity,...(isOwner?{owner:true,name:owner.name||identity.name}:{}),
            ...(numberedSeat&&isOwner&&person.audioOnly?{videoSeat:true}:{}),...(leftAligned?{labelAlign:'left'}:{})};
        });
        return {source:row.source,time,end,participants};
      };
      if(!conflicts.size)return eventAt(row.time,end);
      const boundaries=[...new Set(frame.participants.map(person=>conflicts.get(keyFor(person))).filter(time=>time>row.time&&time<end))]
        .sort((a,b)=>a-b);
      return [row.time,...boundaries].map((time,index)=>eventAt(time,boundaries[index]??end));
    }).filter(event=>event.end>event.time);
    const rosters=this.store.all('SELECT r.* FROM radio_rosters r JOIN sources s ON s.id=r.source WHERE s.session=? AND r.time<? AND r.end>? ORDER BY r.time',id,to,scanFrom);
    if(!rosters.length && !sei.some(e=>e.layout==='douyin-radio'))return sei.filter(event=>event.end>from);
    const captions=this.store.all('SELECT f.* FROM radio_subtitles f JOIN sources s ON s.id=f.source WHERE s.session=? AND f.time<? AND f.end>? ORDER BY f.time',id,to,scanFrom);
    const subtitleRows=Map.groupBy(captions.map(row=>({...row,data:JSON.parse(row.data)})),row=>row.source);
    const bySource=Map.groupBy(sei,e=>e.source), byRoster=Map.groupBy(rosters,r=>r.source),result=[];
    for(const source of sources.values()){
      const frames=bySource.get(source.id)||[], rows=byRoster.get(source.id)||[];
      if(!rows.length && !frames.some(e=>e.layout==='douyin-radio')){for(const event of frames)result.push(event);continue;}
      const radio=this.store.setting('recording-radio:'+source.id)||{};
      const snapshots=rows.map(row=>{
        const data=JSON.parse(row.data);
        return {time:Math.max(scanFrom,row.time),end:Math.min(row.end,source.start+source.duration),
          channel:data.channel,layoutId:data.layoutId,scene:data.scene,seatCount:data.seatCount,participants:radioParticipants(data,source.id,id,people)};
      }).filter(e=>e.end>e.time);
      const first=Math.min(frames[0]?.time??Infinity,snapshots[0]?.time??Infinity);
      const previous=Number.isFinite(first)&&snapshots.length?this.store.get('SELECT data FROM linkmic_frames WHERE source=? AND time<? ORDER BY time DESC LIMIT 1',source.id,first):null;
      const expectedRoom=this.store.setting('linkmic-owner:'+source.id)?.roomId;
      const timeline=mergeRadioTimeline(withRadioSubtitles(frames,subtitleRows.get(source.id)||[]),snapshots,source.id,{...radio,expectedRoom},previous&&JSON.parse(previous.data));
      for(const event of withRadioMotion(timeline))if(event.end>from)result.push(event);
    }
    return result.filter(event=>event.end>from).sort((a,b)=>a.time-b.time);
  }
  cameraEvents(id,from=0,to=Infinity) {
    const sources=this.store.sources(id),byId=new Map(sources.map(s=>[s.id,s]));
    const events=this.store.all('SELECT f.* FROM camera_frames f JOIN sources s ON s.id=f.source WHERE s.session=? AND f.time<? AND f.end>? ORDER BY f.time',id,to,from)
      .map(row=>({source:row.source,time:row.time,end:Math.min(row.end,byId.get(row.source).start+byId.get(row.source).duration),layout:cameraLayout(JSON.parse(row.data).layout)}));
    // A selected independent Douyin stream carries an explicit API crop. Use
    // it only for that exact source; timestamped SEI takes precedence, even off.
    for(const source of sources) {
      const layout=cameraLayout(this.store.setting('recording-camera:'+source.id));
      if(!layout)continue;
      const first=this.store.get('SELECT MIN(time) AS time FROM camera_frames WHERE source=?',source.id)?.time;
      const end=Math.min(source.start+source.duration,first??Infinity);
      if(end>from&&source.start<to&&end>source.start)events.push({source:source.id,time:source.start,end,layout});
    }
    return events.filter(e=>e.end>e.time&&e.layout).sort((a,b)=>a.time-b.time);
  }
  async close(){this.closed=true;this.abort.abort();for(const id of this.radioCaptures.keys())this.finishRadio(id);await Promise.allSettled([...this.pending.values(),...this.refreshes.values()]);}
}


export {linkmicAss} from './linkmic-captions.js';
