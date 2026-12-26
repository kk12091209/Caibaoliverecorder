import { Writable } from 'node:stream';
import { scrubAvcSample } from './scrub-avc.js';
import { randomUUID } from 'node:crypto';
import { sourceStream, seekBase } from './source-stream.js';
import { exportPictureSize } from './export-plan.js';
import { videoGeometryFilter } from './export-encoding.js';
import { PreviewRequests, previewCancelled } from './preview-requests.js';
import { PREVIEW_WINDOW_SECONDS, previewFrameAt, previewSourceAt } from '../shared/preview-position.js';
import { sourcePlaybackEnd } from '../shared/recording-seams.js';
import { isRadioStage } from '../shared/linkmic-labels.js';
import { CHORUS_SCENE } from '../shared/radio-layout.js';

const normal="scale=w='min(1280,iw)':h=-2";

export async function previewVideoGeometry(media, source,start,end,signal) {
  if(!media.store.linkmic)return normal;
  const events=media.store.linkmic.events(source.session,start,end).filter(event=>event.source===source.id);
  const stages=events.filter(isRadioStage);
  if(!stages.length)return normal;
  const cached=media.store.setting('metadata:'+source.id);
  if(cached&&(cached.width!==cached.height||cached.width>360)&&!stages.some(event=>event.scene===CHORUS_SCENE))return normal;
  const info=await media.probeSource(source,start,{signal,interactive:true});
  const {width,height}=exportPictureSize(info,[source],events,[{start,end}]);
  return width===720&&height===1280?videoGeometryFilter(info,width,height)||normal:normal;
}

export async function previewPicture(media, source,start,signal) {
  const end=sourcePlaybackEnd(source);
  const fps=source.metadata?.fps;
  const window=fps>0?Math.max(.5,Math.min(4,2/fps)):1.25;
  const seamEnd=source.seamToNext;
  const hasSeamHead=media.store.sources(source.session).some(previous=>previous.seamToNext?.next===source.id);
  const geometry=await media.previewVideoGeometry(source,start,Math.min(start+window,end),signal);
  let precedingFrame;
  const decode=async target=>{
    const fromHead=hasSeamHead&&target<=source.start+.0001;
    const base=fromHead?source.start:seekBase(media.store,source.id,target);
    if(base===undefined)return null;
    const to=Math.min(end,start+window);
    let nearestPts;
    const input=ioSignal=>sourceStream(media.store,source.id,target,to,{
      signal:ioSignal,wholeSource:fromHead,seamEnd,
      onVideoPts(ms) {
        const time=base+ms/1000;
        if(time<target&&time<end)precedingFrame=Math.max(precedingFrame??source.start,time);
        if(time>=target-.0001&&time<end)nearestPts=Math.min(nearestPts??Infinity,time);
      }
    });
    const chunks=[];
    let length=0,frameTime;
    const output=new Writable({write(chunk,_,callback){
      length+=chunk.length;
      if(length>2*1024*1024){callback(new Error('预览图片过大。'));return;}
      chunks.push(chunk);
      callback();
    }});
    const from=Math.max(0,target-base-.0001).toFixed(4);
    await media.process(['-loglevel','info','-copyts','-fflags','+genpts','-probesize','1000000','-analyzeduration','1000000',
      '-threads','2','-f','flv','-i','pipe:0','-map','0:v:0',
      '-vf',`select='gte(t,${from})',showinfo,${geometry===normal?'':geometry+','}scale=w='min(480,iw)':h=-2`,
      '-frames:v','1','-c:v','mjpeg','-pix_fmt','yuvj420p','-q:v','4','-threads','1','-f','image2pipe','pipe:1'],{
      input,output,signal,interactive:true,
      progress(log){
        const pts=/showinfo[^\n]*\bn:\s*0\s+pts:\s*-?\d+\s+pts_time:\s*([-+\d.eE]+)/.exec(log)?.[1];
        if(pts!==undefined&&Number.isFinite(Number(pts)))frameTime=base+Number(pts);
      }
    });
    if(signal.aborted)throw previewCancelled();
    // A valid JPEG may arrive without a complete showinfo line on stderr.
    // Fall back to the nearest eligible presentation timestamp, never the pointer time.
    frameTime ??= nearestPts;
    const jpeg=Buffer.concat(chunks,length);
    if(!Number.isFinite(frameTime)||frameTime>=end||length<4||jpeg.readUInt16BE(0)!==0xffd8||jpeg.readUInt16BE(length-2)!==0xffd9)return null;
    return {jpeg,time:frameTime};
  };
  const picture=await decode(start);
  if(picture)return picture;
  const previous=precedingFrame??Math.max(source.start,start-window);
  return previous<start?decode(previous):null;
}

export async function previewInternal(media, sessionId, start, response, signal, frame=false) {
  if(signal?.aborted)throw previewCancelled();
  media.assertSessionAvailable(sessionId);
  while(media.previews.size>=3){
    const draining=[...media.previews.values()].filter(item=>item.signal?.aborted||item.controller?.signal?.aborted);
    if(!draining.length)throw new Error('同时预览数量已达上限，请关闭其他预览窗口。');
    // A reload has a new page identity, but its old disconnected producer
    // still must finish. Do not mistake those draining jobs for open windows.
    await (media.previewRequests??=new PreviewRequests()).waitForRelease(Promise.race(draining.map(item=>item.done)),signal||new AbortController().signal);
    media.assertSessionAvailable(sessionId);
    if(signal?.aborted)throw previewCancelled();
  }
  const token=randomUUID(),controller=new AbortController();
  signal=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
  // Deletion, shutdown and the next preview all wait for this entire reader,
  // including seam lookup before FFmpeg has opened the output stream.
  const done=Promise.withResolvers();
  media.previews.set(token,{sessionId,controller,signal,done:done.promise});
  try {
    let sources=media.store.sources(sessionId);
    if(sources.length>1&&media.store.session(sessionId).room>0){
      await media.store.indexRecordingSeams?.(sessionId);
      if(signal.aborted)throw previewCancelled();
      media.assertSessionAvailable(sessionId);
      sources=media.store.sources(sessionId);
    }
    const {source,time}=frame?previewFrameAt(sources,start):previewSourceAt(sources,start,.05);
    if(frame) {
      if (source && frame === 'avc') {
        const sample = await scrubAvcSample(media, source, time, signal, normal);
        if (signal.aborted) throw previewCancelled();
        media.assertSessionAvailable(sessionId);
        if (sample) {
          response.writeHead(200, {
            'Content-Type':'application/octet-stream', 'Content-Length':sample.bytes.length,
            'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
            'X-Caibo-AVC-Base':String(sample.base),'X-Caibo-AVC-Target':String(sample.start)
          });
          response.end(sample.bytes);
          return;
        }
      }
      const picture=source?await media.previewPicture(source,time,signal):null;
      if(signal.aborted)throw previewCancelled();
      media.assertSessionAvailable(sessionId);
      if(!picture){response.writeHead(204,{'Cache-Control':'no-store'});response.end();return;}
      response.writeHead(200,{
        'Content-Type':'image/jpeg','Content-Length':picture.jpeg.length,'Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff','X-Caibo-Frame-Time':picture.time.toFixed(4)
      });
      response.end(picture.jpeg);
      return;
    }
    start=time;
    if (!source) throw new Error('所选位置暂未录到画面，或处于直播断流区间。');
    const hasSeamHead=sources.some(previous=>previous.seamToNext?.next===source.id);
    const readFromHead=hasSeamHead&&start>=source.start&&start<=source.start+.0001;
    const base=readFromHead?source.start:seekBase(media.store,source.id,start);
    if(base===undefined)throw new Error('正在等待关键帧。');
    const to=start+PREVIEW_WINDOW_SECONDS;
    const seamEnd=source.seamToNext?.videoCut<=to?source.seamToNext:undefined;
    const end=Math.min(to,seamEnd?.videoCut??Infinity,source.start+source.duration);
    const previewGeometry=await media.previewVideoGeometry(source,start,end,signal);
    if(signal.aborted)throw previewCancelled();
    media.assertSessionAvailable(sessionId);
    const input=ioSignal=>sourceStream(media.store,source.id,readFromHead?source.start:start,to,{follow:true,signal:ioSignal,wholeSource:readFromHead,seamEnd});
    const args=['-fflags','+genpts','-probesize','1000000','-analyzeduration','1000000','-f','flv','-i','pipe:0','-ss',String(Math.max(0,start-base))];
    // Let the first video bytes send the headers. Cancellation can still
    // happen while waiting for the scheduler's interactive encoder slot.
    response.setHeader('Content-Type','video/mp4');
    response.setHeader('Cache-Control','no-store');
    response.setHeader('X-Content-Type-Options','nosniff');
    const output=['-t',String(PREVIEW_WINDOW_SECONDS),'-map','0:v:0','-map','0:a:0?','-vf',previewGeometry,'-c:v','libx264','-preset','ultrafast','-crf','24','-threads','2','-pix_fmt','yuv420p','-g','30','-bf','0',
        '-c:a','aac','-b:a','128k','-movflags','frag_keyframe+empty_moov+default_base_moof','-flush_packets','1','-f','mp4','pipe:1'];
    await media.process([...args,...output],{input,output:response,signal,interactive:true});
  } catch(error) {
    if(signal.aborted && error?.code!=='PREVIEW_CANCELLED' &&
      (error?.name==='AbortError'||error?.code==='ABORT_ERR'))throw previewCancelled();
    throw error;
  } finally { media.previews.delete(token);done.resolve(); }
}
