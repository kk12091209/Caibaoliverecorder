import fs from 'node:fs/promises';
import {setTimeout as delay,setImmediate as yieldTurn} from 'node:timers/promises';
import {chatEventsWithOffsets} from './chat-xml.js';
import {savedGiftStyle} from '../shared/gifts.js';
import {hasLinkmicOverlay,isRadioStage} from '../shared/linkmic-labels.js';

// Canonical layout still sorts/clones a whole session before its cooperative
// yields. Keep that work bounded while a recorder shares this event loop.
// This gate defers work, never filters comments or changes the final output.
export function liveLayoutWithinBudget(store,id) {
  const comments=store.get('SELECT COUNT(*) AS count FROM (SELECT 1 FROM danmaku WHERE session=? LIMIT 50001)',id).count;
  if(comments>50000)return false;
  const style=savedGiftStyle(store);
  if(style.export||style.scExport){
    // Bound the synchronous SQLite snapshot, including combo history. Large
    // timelines still get the complete renderer once the recording is closed.
    const count=store.get('SELECT COUNT(*) AS n FROM (SELECT 1 FROM gift_events WHERE session=? LIMIT 18001)',id).n;
    if(count>18000)return false;
    const updates=store.get('SELECT COUNT(*) AS n FROM (SELECT 1 FROM gift_events g JOIN gift_updates u ON u.event=g.id WHERE g.session=? LIMIT ?)',id,18001-count).n;
    if(count+updates>18000)return false;
  }
  const frames=store.get('SELECT COUNT(*) AS count FROM (SELECT 1 FROM linkmic_frames f JOIN sources s ON s.id=f.source WHERE s.session=? LIMIT 10001)',id).count;
  const cameras=store.get('SELECT COUNT(*) AS count FROM (SELECT 1 FROM camera_frames f JOIN sources s ON s.id=f.source WHERE s.session=? LIMIT 10001)',id).count;
  if(frames+cameras>10000)return false;
  const rosters=store.get('SELECT COUNT(*) AS count FROM (SELECT 1 FROM radio_rosters r JOIN sources s ON s.id=r.source WHERE s.session=? LIMIT ?)',id,10001-frames-cameras).count;
  if(frames+cameras+rosters>10000)return false;
  const subtitles=store.get('SELECT COUNT(*) AS count FROM (SELECT 1 FROM radio_subtitles f JOIN sources s ON s.id=f.source WHERE s.session=? LIMIT ?)',id,10001-frames-cameras-rosters).count;
  return frames+cameras+rosters+subtitles<=10000;
}

// Keep one unit near the 18 s work allowance even at 1x input. A
// cancellation can only lose the unfinished unit. All sizes divide 60.
export function liveBlockSeconds(pace,standard=60,measured=false) {
  if(standard!==60)return standard;
  if(pace?.mode==='software')return pace.readRate<2?12:30;
  return measured||pace?.mode==='hardware'?30:standard;
}

// Reconnected sources may change size. Bound both the decoder and the
// presentation surface, including audio-only rooms with a larger backdrop.
export function livePictureFits(pace,source,output){
  if(!pace)return true;
  return [source,output].every(({width,height,fps})=>Number.isInteger(width)&&width>0&&
    Number.isInteger(height)&&height>0&&width*height<=pace.maxPixels&&Number.isFinite(fps)&&fps>0&&fps<=60);
}

// Only sealed full blocks may run while the writer is active. The tail is a
// latency cushion, never proof that an index or codec is ready.
export async function liveRenderBlocks(sources,blocks,{tailSeconds=90,blockSeconds=60,rangeStatus,signal}={}) {
  const tail=Number.isFinite(tailSeconds)?Math.max(0,tailSeconds):90;
  const recordedThrough=Math.max(0,...sources.map(source=>source.start+source.duration)),cutoff=recordedThrough-tail;
  const future=blocks.filter(block=>Math.abs(block.endMs-block.startMs-blockSeconds*1000)<.001&&block.endMs/1000>cutoff).map(block=>block.endMs/1000+tail);
  for(const source of sources)if(source.closed!==2)future.push(source.start+(Math.floor(source.duration/blockSeconds)+1)*blockSeconds+tail);
  const nextEligibleAt=future.length?Math.min(...future):null;
  const selected=[];let waiting='tail',turn=performance.now();
  for(const block of blocks){
    if(performance.now()-turn>6){await yieldTurn();turn=performance.now();}
    signal?.throwIfAborted();
    if(Math.abs(block.endMs-block.startMs-blockSeconds*1000)>.001||block.endMs/1000>cutoff)continue;
    const state=rangeStatus?.(block.source,block.startMs/1000,block.endMs/1000);
    if(!state?.ready||!state.codecStable){waiting=state?.codecStable===false?'codec':'metadata';continue;}
    selected.push(state.progressStamp?{...block,progressStamp:state.progressStamp}:block);
  }
  return {blocks:selected,waiting,nextEligibleAt,retryAfterMs:waiting==='tail'&&nextEligibleAt!==null?Math.max(1000,Math.min(30000,Math.ceil((nextEligibleAt-recordedThrough)*1000))):10000};
}

// Normalize precisely the interval which ASS and avatarFilter render. A live
// SEI frame whose end is extended beyond this block must not invalidate it.
export function blockLinkmicEvents(events=[],source,from,to) {
  return events.filter(event=>event.source===source&&event.time<to&&event.end>from&&hasLinkmicOverlay(event))
    .map(event=>({...event,time:Math.max(from,event.time),end:Math.min(to,event.end),
      ...(isRadioStage(event)?{radioStageVersion:5}:{})}));
}

export async function liveMetadataReady(store,sources,signal) {
  // Take a fixed watermark. A busy chat file can grow on every poll, even
  // when indexing is healthy. Wait at most two ordinary ingestion turns
  // for already observed events. Never run ingestion on the render lane.
  const deadline=performance.now()+550;
  for(const source of sources){
    if(signal?.aborted)return false;
    const current=store.get('SELECT xmlpos,pos FROM sources WHERE id=?',source.id);
    if(!current)return false;
    const key='linkmic-index:'+source.id;
    const progress=store.setting(key);
    if(!progress||progress.staging||progress.rebuild||!['chunks','original'].includes(progress.mode))return false;
    const chunk=progress.mode==='chunks';
    const required=chunk?(store.get('SELECT MAX(seq) AS seq FROM chunks WHERE source=?',source.id)?.seq??-1)+1:current.pos;
    let xmlEnd=current.xmlpos,file;
    if(source.xml)try {
      file=await fs.open(source.xml,'r');
      const stat=await file.stat();
      if(!stat.isFile()||current.xmlpos>stat.size)return false;
      const remaining=stat.size-current.xmlpos;
      if(remaining>65536)return false;
      if(remaining){
        const bytes=Buffer.alloc(remaining),read=await file.read(bytes,0,bytes.length,current.xmlpos);
        if(read.bytesRead!==remaining)return false;
        // Match the ingestor's UTF-8 byte offsets, including retracts and
        // clock receipts. Whitespace and a torn final tag do not advance it.
        for(const event of chatEventsWithOffsets(bytes.toString('utf8'),current.xmlpos))xmlEnd=event.end;
      }
    }catch(error){if(['ENOENT','EACCES'].includes(error.code))return false;throw error;}
    finally{await file?.close();}
    let index=progress,xml=current.xmlpos;
    while(true){
      if(!index||index.staging||index.rebuild||index.mode!==progress.mode||signal?.aborted)return false;
      const position=chunk?index.seq:index.pos;
      if(Number.isSafeInteger(position)&&position>=required&&xml>=xmlEnd)break;
      if(!store.ingestor?.timer||performance.now()>=deadline)return false;
      await delay(50,undefined,{signal});
      if(store.closed||!store.ingestor?.timer)return false;
      const fresh=store.get('SELECT xmlpos,error FROM sources WHERE id=?',source.id);
      if(!fresh||fresh.error||fresh.xmlpos<current.xmlpos)return false;
      xml=fresh.xmlpos;index=store.setting(key);
    }
  }
  return true;
}
