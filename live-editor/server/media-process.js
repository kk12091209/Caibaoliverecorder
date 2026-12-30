import { stopChild } from './child-stop.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { videoMetadata } from './export-encoding.js';

export function combinedSignal(media, signal) {
  const jobSignal=media.exportContext?.getStore()?.controller.signal;
  return jobSignal?(signal?AbortSignal.any([signal,jobSignal]):jobSignal):signal;
}

function withSpawn(media,directory,background,run){
  if(directory&&background&&media.preparationContext?.getStore()?.live&&media.temporaryWorkspaces?.withLiveSpawn)
    return media.temporaryWorkspaces.withLiveSpawn(directory,run);
  return run();
}

export function spawnTracked(media, executable,args,options,directory,registerLive) {
  if(media.closed)throw new Error('视频服务已关闭。');
  if(registerLive){
    const child=spawn(executable,args,options);
    registerLive(child).catch(()=>stopChild(child));
    return child;
  }
  const ticket=media.temporaryWorkspaces.beforeSpawn(directory);let child;
  try {
    child=spawn(executable,args,options);
    media.temporaryWorkspaces.spawned(ticket,child.pid);
  } catch(error) {
    if(child){child.once('error',()=>{});child.once('close',()=>media.temporaryWorkspaces.childExited(ticket,child.pid));stopChild(child);}
    else if(ticket)try{media.temporaryWorkspaces.spawned(ticket,null);}catch{}
    throw error;
  }
  child.once('close',()=>media.temporaryWorkspaces.childExited(ticket,child.pid));
  return child;
}

export async function processExportVideo(media, args, options) {
  const index=args.findIndex(arg=>arg==='-vf'||arg==='-filter_complex');
  if(index<0||Buffer.byteLength(args[index+1])<8192)return media.process(args,options);
  // Large graphs exceed the Windows command-line limit even with shallow expressions.
  const file=`filter-${randomUUID()}.txt`,location=path.join(options.cwd,file);
  try{
    await fs.writeFile(location,args[index+1],{flag:'wx'});
    const fromFile=args[index]==='-vf'?'-/filter:v':'-/filter_complex';
    return await media.process([...args.slice(0,index),fromFile,file,...args.slice(index+2)],options);
  }finally{
    await fs.unlink(location).catch(()=>{});
  }
}

// A suspended host can deliver a long-overdue timer before queued progress
// or the child's close event. Give that I/O one bounded turn to catch up.
// Only advancing counters start a new deadline. A second timer never extends
// itself, even if the host sleeps again.
export function mediaDeadline(media,delayMs,expire,now=()=>performance.now()){
  let timer,due;
  const stop=()=>{clearTimeout(timer);timer=null;};
  const check=()=>{
    if(now()-due<2000){expire(false);return;}
    const operation=media.exportContext?.getStore();
    if(operation)operation.delayedTimers=(operation.delayedTimers||0)+1;
    timer=setTimeout(()=>expire(true),Math.min(5000,delayMs));timer.unref?.();
  };
  const refresh=()=>{
    stop();due=now()+delayMs;
    timer=setTimeout(check,delayMs);timer.unref?.();
  };
  return {stop,refresh};
}

export function processInternal(media,args,options={}){
  return withSpawn(media,options.cwd,options.background,register=>runProcess(media,args,options,register));
}
function runProcess(media, args, { input, output, signal, progress, cwd, background=false, interactive=false, idleMs=120000, parallelAss, assTool, onFrame }, register) {
  signal=combinedSignal(media,signal);
  const exportSignal=media.exportContext?.getStore()?.controller.signal;
  if(media.closed)return Promise.reject(new Error('视频服务已关闭。'));
  if(signal?.aborted)return Promise.reject(Object.assign(new Error('处理已取消。'),{name:'AbortError'}));
  // A live preview may be waiting for its next chunk, or for the browser
  // to read its last one. The idle watchdog must release both waits.
  const ioController=new AbortController();
  const source=typeof input==='function'?input(ioController.signal):input;
  const child = media.spawnTracked(assTool ?? media.ffmpeg, ['-hide_banner','-loglevel','warning','-nostdin','-progress','pipe:3','-nostats',...args], { cwd, windowsHide: true, stdio: ['pipe', output ? 'pipe' : 'ignore', 'pipe','pipe'] },cwd,register);
  media.children.add(child);if(background)media.backgroundChildren.add(child);if(interactive)media.interactiveChildren.add(child); let log = '', diagnosticTail='', expressionFilter, failedEnable=false, expressionMemoryError=false;
  try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
  child.stderr.on('data', bytes => {
    const diagnostic=diagnosticTail+bytes;
    diagnosticTail=diagnostic.slice(-256);
    expressionFilter??=/\[(?:Parsed_)?(overlay|drawbox)(?:_\d+)? @ [^\]\r\n]+\] Error when evaluating the expression/.exec(diagnostic)?.[1];
    failedEnable||=/' for enable(?:\s|$)/.test(diagnostic);
    expressionMemoryError||=diagnostic.includes('Cannot allocate memory');
    log=(log+bytes).slice(-16000);progress?.(log);
  });
  const done = new Promise((resolve, reject) => {
    let spawnError;
    child.once('error',error=>{spawnError=error;});
    child.once('close',code=>{
      media.children.delete(child);media.backgroundChildren.delete(child);media.interactiveChildren.delete(child);
      if(signal?.aborted||code===0)resolve();
      else if(spawnError)reject(spawnError);
      else if(expressionFilter&&failedEnable&&expressionMemoryError)
        reject(Object.assign(new Error('FFmpeg 无法解析叠加效果的时间条件。'),{code:'EXPORT_OVERLAY_EXPRESSION',filter:expressionFilter}));
      else {
        const failure = new Error(`视频处理失败 (${code})：${log.slice(-1200)}`);
        if (assTool) failure.assToolFailure=true;
        reject(failure);
      }
    });
  });
  const inputStream = source ? Readable.from(source,{objectMode:false,highWaterMark:256*1024}) : null;
  // Mark cancellation as an error on the readable as well as closing stdin.
  // A normal destroy racing its async iterator's final read can leave Node's
  // pipeline waiting for an end event that the destroyed stream cannot emit.
  let stalled=false,lateDeadline=false,tail='';const counters=new Map();
  const idle=mediaDeadline(media,idleMs,late=>{stalled=true;lateDeadline=late;abort();});
  const abort = () => {
    idle.stop();
    ioController.abort();
    inputStream?.destroy(Object.assign(new Error('媒体输入已取消。'),{name:'AbortError',code:'ABORT_ERR'}));
    child.stdin.destroy();stopChild(child);
  };
  signal?.addEventListener('abort', abort, { once: true });
  const touch=()=>{if(!ioController.signal.aborted)idle.refresh();};
  const progressPipe=args.some((value,index)=>value==='-progress'&&args[index+1]==='pipe:2')?child.stderr:child.stdio[3];
  // An in-flight filter graph cannot change width without restarting its
  // encoder. Yield CPU on genuine progress notifications instead. No new
  // polling timer, no lost output and no effect on the recorder process.
  if (parallelAss && progressPipe) {
    const yieldOnPressure=()=>{
      if (child.killed || child.exitCode!=null || child.signalCode!=null || !child.pid) return;
      try {
        if (!parallelAss.shouldYield()) return;
        progressPipe.off('data',yieldOnPressure);
        os.setPriority(child.pid,os.constants.priority.PRIORITY_LOW);
      } catch { /* Scheduling is best effort and must never fail an export. */ }
    };
    progressPipe.on('data',yieldOnPressure);
    child.once('close',()=>progressPipe.off('data',yieldOnPressure));
  }
  progressPipe?.on('data',bytes=>{
    tail+=bytes;
    const lines=tail.split('\n');tail=lines.pop().slice(-1000);
    for(const line of lines){
      const match=/^(frame|out_time_us|total_size)=\s*(\d+)\r?$/.exec(line);
      if(match&&counters.get(match[1])!==match[2]){
        counters.set(match[1],match[2]);touch();
        if(match[1]==='frame')onFrame?.(Number(match[2]));
      }
    }
  });
  touch();
  const inputDone = inputStream ? pipeline(inputStream, child.stdin).catch(e => { if (!['EPIPE','ERR_STREAM_DESTROYED','ERR_STREAM_PREMATURE_CLOSE'].includes(e.code) && !signal?.aborted) { stopChild(child); throw e; } }) : (child.stdin.end(), Promise.resolve());
  // A paused native player may stop draining the response. Killing FFmpeg
  // alone cannot release that blocked pipe; cancel both ends before handoff.
  const outputDone = output ? pipeline(child.stdout, output, {signal:ioController.signal}).catch(e => { stopChild(child); if (!signal?.aborted) throw e; }) : Promise.resolve();
  if(signal?.aborted)abort();
  // A failed pipe can reject before FFmpeg closes. Do not hand its workspace
  // back to the scheduler or cleanup until every pipe and the child settles.
  return Promise.allSettled([done,inputDone,outputDone]).then(results=>{
    if(exportSignal?.aborted)throw Object.assign(new Error('导出已取消。'),{code:'EXPORT_CANCELLED'});
    if(stalled)throw Object.assign(new Error('媒体处理长时间没有进展，已停止本次任务，可重试。'),{code:'MEDIA_STALLED',lateDeadline});
    const failed=[results[1],results[2],results[0]].find(result=>result.status==='rejected');if(failed)throw failed.reason;
  }).finally(() => {idle.stop();signal?.removeEventListener('abort', abort);});
}

export async function probeInternal(media,file,options={}){
  return withSpawn(media,path.dirname(file),options.background,register=>runProbe(media,file,options,register));
}
function runProbe(media,file,{signal,background=false,kind='video'},register){
  signal=media.exportSignal(signal);
  if(media.closed)return Promise.reject(new Error('视频服务已关闭。'));
  return new Promise((resolve,reject) => {
    if(signal?.aborted)return reject(Object.assign(new Error('处理已取消。'),{name:'AbortError'}));
    const query=kind==='packets'?['-select_streams','v:0','-show_packets','-show_entries','packet=pts_time,dts_time,flags']:
      ['-show_data_hash','sha256','-show_entries','stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt,sample_aspect_ratio,profile,level,time_base,extradata_hash,nb_frames,duration,start_time,has_b_frames,sample_rate,channels,color_primaries,color_transfer,color_space'];
    const child = media.spawnTracked(media.ffprobe, ['-v','error','-analyzeduration','1000000','-probesize','1000000',...query,'-of','json', file], {windowsHide:true},path.dirname(file),register);
    let output='',log='',timedOut=false,oversized=false,spawnError;media.children.add(child);if(background)media.backgroundChildren.add(child);
    const abort=()=>stopChild(child);signal?.addEventListener('abort',abort,{once:true});
    child.stdout.on('data', b => {if(output.length+b.length>8*1024*1024){oversized=true;stopChild(child);}else output+=b;});child.stderr.on('data',b=>log=(log+b).slice(-2000));
    let lateDeadline=false;
    const timeout=mediaDeadline(media,15000,late=>{timedOut=true;lateDeadline=late;stopChild(child);});
    timeout.refresh();
    child.once('error',e=>{spawnError=e;});
    child.once('close',code=>{
      timeout.stop();
      media.children.delete(child);media.backgroundChildren.delete(child);
      signal?.removeEventListener('abort',abort);
      if(signal?.aborted)return reject(Object.assign(new Error('处理已取消。'),{name:'AbortError'}));
      if(oversized)return reject(new Error('媒体索引超过安全读取范围。'));
      if(timedOut)return reject(Object.assign(new Error('读取视频信息超时，请检查素材文件是否可正常访问。'),{code:'MEDIA_STALLED',lateDeadline}));
      if(spawnError)return reject(new Error('无法启动视频信息读取工具：'+spawnError.message));
      if(code){
        const error=new Error('读取视频信息失败：'+(log.trim()||'工具退出码 '+code));
        if(kind==='video'&&/Invalid data found when processing input|moov atom not found/i.test(log))error.code='INVALID_VIDEO_PART';
        return reject(error);
      }
      try{
        const data=JSON.parse(output);
        if(kind==='packets')return resolve(data.packets);
        if(kind==='audio'){
          const audio=data.streams?.filter(s=>s.codec_type==='audio');
          if(audio?.length!==1)throw new Error('需要一条完整音轨。');
          return resolve(audio[0]);
        }
        resolve(videoMetadata(data.streams));
      }catch(error){reject(error);}
    });
  });
}

export async function runBatch(media,active,capacity,max,work) {
  const batch={capacity:Math.max(1,Math.min(max,capacity))};
  active.add(batch);
  try { return await work(); }
  finally { active.delete(batch); media.scheduler?.drain(); }
}
