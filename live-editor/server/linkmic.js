import fs from 'node:fs/promises';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { platformSei, linkmicFrames, cameraFrames } from './linkmic-sei.js';
import { cameraLayout } from '../shared/recording-style.js';
import { LinkmicAvatars } from './linkmic-avatars.js';

import {withRadioSubtitles} from './radio-subtitles.js';
import {RadioRosterCapture,radioParticipants,mergeRadioTimeline} from './radio-roster.js';
import {RADIO_MOTION_SECONDS,withRadioMotion} from './radio-motion.js';
import {installLinkmicStaging,recordTimeline,renewLiveTimeline,publishLinkmicTimeline} from './linkmic-timeline.js';

export const LINKMIC_INDEX_VERSION=15;
const batchBytes=20*1024*1024;
const stamp=tag=>tag.readUIntBE(4,3)+tag[7]*16777216;
const freshProgress=staging=>({version:LINKMIC_INDEX_VERSION,pos:13,seq:0,lengthSize:4,mode:'original',staging});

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
    for(const key of this.retry.keys())if(!active.has(key.split(':')[0]))this.retry.delete(key);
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
      const frame=frames.at(-1)?.frame;
      if(frame&&frame.layout!=='douyin-radio'&&frame.channel)this.refreshPeople(source,frame);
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
  refreshPeople(source,frame) {
    const key=source.id+':'+frame.channel;
    if(this.closed||!this.resolver?.linkmic||this.refreshes.has(key)||(this.retry.get(key)||0)>Date.now())return;
    const owner=this.store.setting('linkmic-owner:'+source.id);
    if(!owner?.roomId||!owner?.id)return;
    this.retry.set(key,Date.now()+15000);
    const operation=this.resolver.linkmic({roomId:owner.roomId,anchorId:owner.id,channel:frame.channel,version:frame.version,
      ...(frame.scene===undefined?{}:{scene:frame.scene}),signal:this.abort.signal})
      .then(async people=>{
        if(this.closed||!this.store.session(source.session))return;
        this.store.transaction(()=>{for(const person of people)this.store.run(
          `INSERT INTO linkmic_people(source,channel,link_id,id,name) VALUES(?,?,?,?,?) ON CONFLICT(source,channel,link_id) DO UPDATE SET
          avatar=CASE WHEN id=excluded.id THEN avatar ELSE '' END,avatar_key=CASE WHEN id=excluded.id THEN avatar_key ELSE '' END,id=excluded.id,name=excluded.name`,
          source.id,frame.channel,person.linkId,person.id,person.name);});
        for(const person of people.filter(p=>frame.participants.some(seat=>seat.audioOnly&&seat.linkId===p.linkId))) {
          if(this.closed)break;
          await this.avatars.capture(source,frame.channel,person,this.abort.signal).catch(()=>{});
        }
      }).catch(()=>{/* Retry independently; a roster outage must not stop video. */})
      .finally(()=>this.refreshes.delete(key));
    this.refreshes.set(key,operation);
  }
  events(id,from=0,to=Infinity) {
    const scanFrom=Math.max(0,from-RADIO_MOTION_SECONDS-.04);
    const sources=new Map(this.store.sources(id).map(source=>[source.id,source]));
    const people=new Map(this.store.all('SELECT p.* FROM linkmic_people p JOIN sources s ON s.id=p.source WHERE s.session=?',id).map(p=>[p.source+':'+p.channel+':'+p.link_id,p]));
    const sei=this.store.all('SELECT f.* FROM linkmic_frames f JOIN sources s ON s.id=f.source WHERE s.session=? AND f.time<? AND f.end>? ORDER BY f.time',id,to,scanFrom).map(row=>{
      const source=sources.get(row.source),frame=JSON.parse(row.data),owner=this.store.setting('linkmic-owner:'+row.source);
      const end=Math.min(row.end,source.start+source.duration);
      if(frame.layout==='douyin-radio')return {source:row.source,time:row.time,end,layout:frame.layout,layoutId:frame.layoutId,scene:frame.scene,
        channel:frame.channel,seatCount:frame.seatCount,participants:frame.participants};
      const participants=frame.participants.map(person=>{
        const found=people.get(row.source+':'+frame.channel+':'+person.linkId);
        const identity=person.owner&&owner?{id:owner.id,name:owner.name}:found?{id:found.id,name:found.name,...(found.avatar?{avatar:found.avatar,avatarUrl:`/api/sessions/${id}/linkmic-avatars/${row.source}/${found.avatar}.png`}:{})}:{};
        const isOwner=frame.platform==='douyin'&&owner?.id&&identity.id===owner.id;
        return {...person,...identity,...(isOwner?{owner:true,name:owner.name||identity.name}:{}),...(frame.platform==='douyin'&&(person.main||person.owner||isOwner)?{labelAlign:'left'}:{})};
      });
      return {source:row.source,time:row.time,end,participants};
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
