import {previewFrameAt} from '../shared/preview-position.js';
import {isRadioStage} from '../shared/linkmic-labels.js';
import {sourcePlaybackEnd} from '../shared/recording-seams.js';
import {keyframe,seekBase,sourceStream} from './source-stream.js';
import {tags} from './storage-files.js';

// A thumbnail is a single AVC keyframe, not an interactive seek. Reuse the
// checked source reader and its storage lease. Never start ffprobe or FFmpeg,
// include audio/metadata, or keep another on-disk copy of a recording.
const MAX_FRAME=640*1024;
const MAX_CHUNK=4*1024*1024;

async function keySample(store,source,start,signal) {
  const base=seekBase(store,source.id,start);
  if(!Number.isFinite(base)||base>start+.15||start-base>10||base>=sourcePlaybackEnd(source))return;
  const chunk=store.get('SELECT c.bytes FROM keyframes k JOIN chunks c ON c.source=k.source AND c.seq=k.seq WHERE k.source=? AND k.time<=? ORDER BY k.time DESC LIMIT 1',source.id,base);
  if(!chunk||chunk.bytes>MAX_CHUNK)return;
  let config;
  for await(const page of sourceStream(store,source.id,base,base+.05,{signal})){
    signal.throwIfAborted();
    if(page.length===13&&page.toString('ascii',0,3)==='FLV')continue;
    const {items,consumed}=tags(page,Infinity,false);
    if(consumed!==page.length)return;
    for(const tag of items){
      if(tag[0]!==9)continue;
      if(tag.length<=20||tag.length>MAX_FRAME||(tag[11]&15)!==7)return;
      if(tag[12]===0){config=tag;continue;}
      if(!config||!keyframe(tag)||config.length+tag.length>MAX_FRAME)return;
      return {base,bytes:Buffer.concat([config,tag])};
    }
  }
}

// One opportunistic read for the entire workbench. It is tracked like a
// background probe so delete/close can abort and await it. It never enters
// the foreground queue or causes live preprocessing to yield.
export async function filmstripFrame(media,sessionId,start,signal) {
  media.assertSessionAvailable(sessionId);
  const now=performance.now();
  if(media.stripReading||now<media.stripAfter||media.hasForegroundWork({includeInteractive:false}))return;
  const live=media.isRecording?.();
  if(live&&!media.preparation?.canReadFrame(sessionId))return;
  media.stripAfter=now+(live?500:30);
  const sources=media.store.sources(sessionId);
  const {source,time}=previewFrameAt(sources,start);
  if(!source||source.error||source.seamToNext||sources.some(s=>s.seamToNext?.next===source.id)||
    (source.closed!==2&&time>source.start+source.duration-3)||
    media.store.linkmic?.events(sessionId,time,time+.15).some(isRadioStage))return;
  const controller=new AbortController();
  const stop=AbortSignal.any([signal,controller.signal,AbortSignal.timeout(1000)]);
  const op={sessionId,controller,background:true,done:keySample(media.store,source,time,stop)};
  media.stripReading=op;
  media.probes.add(op);
  try{
    const result=await op.done;
    stop.throwIfAborted();
    media.assertSessionAvailable(sessionId);
    if(media.isRecording?.()&&!media.preparation?.canReadFrame(sessionId))return;
    return result;
  }finally{
    media.probes.delete(op);
    media.stripReading=null;
  }
}
