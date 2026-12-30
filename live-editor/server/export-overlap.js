import { createReadStream } from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { copyOriginal } from './export-plan.js';
import { copyFullAudio } from './export-audio.js';
import { mediaFailure } from './media-retry.js';

const GiB=1024**3;
const deferred=()=>Object.assign(new Error('录制或预览优先，等待独立封装。'),{code:'COPY_DEFERRED'});
function busy(media){
  return media.closed||media.isRecording?.()||media.previews?.size||media.interactiveChildren?.size||
    media.canStartAutomaticMedia?.()===false||media.scheduler?.queue?.some(item=>item.kind==='interactive')||
    [...(media.scheduler?.active||[])].some(item=>item.kind==='interactive');
}

// A single, revocable copy lane. It may only remux finished samples. It never
// reserves a render/preview slot: the concat reader can wait for a producer,
// so sharing its semaphore with the producer would deadlock on a busy host.
export async function runSpareCopy(media,args,options){
  const operation=media.exportContext?.getStore();
  const {stage,signal}=options;
  const codec=stage==='audio'?'-c:a':'-c';
  const copyOnly=args.includes(codec)&&args[args.indexOf(codec)+1]==='copy'&&!args.includes('-c:v')&&
    (stage==='audio'?args.includes('-vn')&&!args.includes('-c'):!args.includes('-c:a'));
  if(!operation||media.spareCopy||busy(media)||!['copy','mux','audio'].includes(stage)||!copyOnly)throw deferred();
  signal?.throwIfAborted();
  const controller=new AbortController(),started=performance.now();
  const combined=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
  const timer=setInterval(()=>{if(busy(media))controller.abort();},250);
  timer.unref();
  media.spareCopy=controller;
  try{
    await media.processInternal(args,{...options,signal:combined});
    combined.throwIfAborted();
  }finally{
    clearInterval(timer);
    media.spareCopy=null;
    const stats=operation.stages[stage]??={count:0,waitMs:0,workMs:0};
    stats.count++;stats.workMs+=Math.round(performance.now()-started);
  }
}

export async function canOverlap(media,job,plan,parts){
  const source=plan.sourceExport;
  const canCopy=job.mode==='dual'?source?.canCopyOriginal:job.mode==='danmaku'&&source?.canCopyStreams&&
    !job.audioStreamCopyFallback&&(source.entries?.[0]?.info?.audioStreams===0||source.entries?.[0]?.info?.audioCodec==='aac');
  if(!plan.profile.encoder?.hardware||plan.profile.encoder.maxSessions===1||plan.cpuCheckpoints||
    plan.power==='conserve'||plan.power==='unknown'||['single','legacy'].includes(media.idlePolicy?.mode)||
    !plan.fullExport||!canCopy||job.processingRecovery||source?.entries?.length!==1||
    !(source.duration>=300)||parts.length<6||
    parts.some(p=>p.file||p.cached||p.reuse||p.repairSpec)||busy(media)||!media.exportContext?.getStore())return false;
  try{
    const sample=await media.idlePolicy?.resources({maxAgeMs:5000});
    return sample?.cores>=6&&sample.total>=8*GiB&&sample.available>=Math.max(3*GiB,sample.total*.15)&&!busy(media);
  }catch{return false;}
}

function failed(error){return {error};}
function fatal(error){
  // No retry on an explicit space, access, device, or temporary storage fault.
  return ['action','temporary'].includes(mediaFailure(error));
}

// One temporary MP4 in the concat list is delivered through FFmpeg's stdin.
// Its first byte is held until every worker has finished and all video
// signatures agree. The reader can copy the verified prefix while the last
// workers finish, without ever opening a file that is still being written.
export class ExportOverlap {
  constructor(renderer,plan,count,workDir,dual){
    this.renderer=renderer;
    this.media=renderer.media;
    this.workDir=workDir;
    this.fps=plan.profile.fps;
    this.name=dual?'final-danmaku.mp4':'final.mp4';
    this.audio=plan.sourceExport.entries[0].info.audioStreams?(dual?'final.mp4':'audio.m4a'):null;
    this.gate=count-(count>=32?4:2);
    this.controller=new AbortController();
    this.barrier=Promise.withResolvers();
    this.operation=this.media.exportContext.getStore();
    const copy=dual?copyOriginal(this.media,plan.sourceExport,workDir,'final.mp4',this.controller.signal)
      :this.audio?copyFullAudio(this.media,plan.sourceExport,this.fps,workDir,this.controller.signal):Promise.resolve(null);
    this.original=copy.then(file=>{
      if(this.audio&&!file)return {ok:false};
      this.ready=true;
      if(dual)this.operation.parallelClean=true;
      else if(this.audio)this.operation.parallelAudio=true;
      return {ok:true};
    },failed);
  }
  beginPrefix(prepared,completed){
    if(!this.ready||this.prefix||completed.size<this.gate||completed.size===prepared.length||
      this.controller.signal.aborted||busy(this.media))return;
    const first=prepared.slice(0,this.gate);
    const signature=this.renderer.encodedInfo.get(first[0]?.file)?.encodingSignature;
    if(!signature||!first.every(p=>{
      const info=this.renderer.encodedInfo.get(p.file);
      return completed.has(p)&&info?.bFrames===0&&info.encodingSignature===signature;
    }))return;
    this.prefix=this.renderer.mux(prepared,this.audio,this.name,this.workDir,'video-overlap.txt',this.fps,{
      gate:this.gate,signal:this.controller.signal,input:signal=>this.pipe(prepared[this.gate].file,signal)
    }).then(()=>({ok:true}),failed);
  }
  async *pipe(file,signal){
    const permit=AbortSignal.any([signal,this.controller.signal]);
    permit.throwIfAborted();
    const listener=new AbortController();
    try{
      await Promise.race([this.barrier.promise,once(permit,'abort',{signal:listener.signal})]);
    }finally{listener.abort();}
    permit.throwIfAborted();
    this.released=true;
    yield* createReadStream(file,{signal:permit,highWaterMark:256*1024});
  }
  async clean(){
    const result=await this.original;
    this.media.assertExportActive();
    if(result.error&&fatal(result.error))throw result.error;
    return !!result.ok;
  }
  // beginPrefix only runs after the original picture/audio copy has settled.
  // Abort before opening the pipe. Never reuse an output containing old bytes.
  async discardPrefix(){
    const prefix=this.prefix;
    if(!prefix)return;
    await this.stop();
    this.prefix=null;
    const result=await prefix;
    this.media.assertExportActive();
    if(result.error&&fatal(result.error))throw result.error;
  }
  async finish(files){
    if(!this.prefix)return false;
    this.barrier.resolve();
    const result=await this.prefix;
    this.media.assertExportActive();
    if(result.error&&fatal(result.error))throw result.error;
    if(!result.ok||!this.released)return false;
    const duration=files.reduce((sum,p)=>sum+p.duration,0);
    let info;
    try{info=await this.media.probe(path.join(this.workDir,this.name));}
    catch(error){
      this.media.assertExportActive();
      if(this.media.closed||fatal(error))throw error;
      return false;
    }
    const first=await this.renderer.inspect(files[0].file);
    if(info.codec!=='h264'||info.bFrames!==0||info.frames!==Math.round(duration*this.fps)||info.fps!==this.fps||
      info.videoStreams!==1||info.audioStreams!==(this.audio?1:0)||info.encodingSignature!==first.encodingSignature||
      !Number.isFinite(info.startTime)||Math.abs(info.startTime)>.00001||!Number.isFinite(info.duration)||
      Math.abs(info.duration-duration)>.00002)return false;
    this.operation.parallelMux=true;
    return true;
  }
  async stop(){
    this.controller.abort();this.barrier.resolve();
    await Promise.allSettled([this.original,this.prefix]);
  }
}
