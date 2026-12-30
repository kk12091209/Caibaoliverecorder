import os from 'node:os';

const hardwareEncoders = [
  { id:'h264_nvenc', label:'NVIDIA 硬件加速', args:['-preset','p4','-rc','vbr','-cq','20','-b:v','0'] },
  { id:'h264_qsv', label:'Intel 硬件加速', args:['-preset','veryfast','-global_quality','20'] },
  { id:'h264_amf', label:'AMD 硬件加速', args:['-usage','transcoding','-quality','balanced','-rc','cqp','-qp_i','23','-qp_p','23'] }
];

export function softwareEncoder() {
  // Leave capacity for recording, decoding and the editor, including on a dual-core PC.
  const threads=Math.max(1,Math.min(6,Math.floor(os.availableParallelism()/2)));
  return { id:'libx264', label:'CPU 编码', hardware:false, threads };
}

export function encoderArguments(encoder, dual=false) {
  return encoder.hardware
    ? ['-c:v',encoder.id,...encoder.args]
    : ['-c:v','libx264','-preset','veryfast','-crf','20','-threads',String(Math.max(1,Math.floor(encoder.threads/(dual?2:1))))];
}

export function videoGeometryFilter(info, width, height) {
  if (info.width === width && info.height === height && info.sampleAspectRatio === '1:1') return '';
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
}

// One decision for the copy path and its diagnostic. Only fixed descriptions
// leave this function. Never include a stream header, user data or path.
export function fullCopyIssue(job,sources,info,base,{keepUnspecifiedAspect=false,videoOnly=false}={}) {
  if(job.scope!=='full'||sources.length!==1||job.ranges?.length!==1)return '精确剪辑或多个选段';
  const source=sources[0],range=job.ranges[0];
  if(source.closed!==2||!(Math.abs(range.start-source.start)<.001&&Math.abs(range.end-source.start-source.duration)<.001))
    return '来源未封口或范围不完整';
  if(!(Math.abs(base-range.start)<.001))return '首帧与关键帧未对齐';
  if(!(info.metadataVersion>=2))return '来源探测信息不完整';
  if(info.codec!=='h264'||info.pixelFormat!=='yuv420p')return '视频编码或像素格式不支持直封';
  if(info.videoStreams!==1||!videoOnly&&!(info.audioStreams<=1&&(info.audioStreams===0||info.audioCodec==='aac')))
    return '音视频轨数量或音频编码不支持直封';
  if(!(info.width%2===0&&info.height%2===0))return '画面尺寸不符合直封条件';
  if(info.sampleAspectRatio!=='1:1'&&!(keepUnspecifiedAspect&&info.sampleAspectRatio==null))return '像素宽高比不符合直封条件';
  return '';
}

export function canCopyFullSource(...args) {
  return !fullCopyIssue(...args);
}

export function videoMetadata(streams) {
  const videos = streams.filter(s => s.codec_type === 'video'), audio = streams.filter(s => s.codec_type === 'audio');
  const video = videos[0];
  if (!video?.width || !video?.height) throw Object.assign(new Error('素材中没有可识别的视频画面。'),{code:'INVALID_VIDEO_PART'});
  const [a, b] = (video.r_frame_rate || '30/1').split('/').map(Number);
  const result = { metadataVersion: 2, width: video.width, height: video.height,
    fps: b && a / b > 0 ? a / b : 30, codec: video.codec_name,
    pixelFormat: video.pix_fmt || null, sampleAspectRatio: video.sample_aspect_ratio || null,
    videoStreams: videos.length, audioStreams: audio.length, audioCodec: audio[0]?.codec_name || null };
  if(video.extradata_hash)result.encodingSignature=JSON.stringify([video.codec_name,video.profile,video.level,video.width,video.height,video.pix_fmt,video.sample_aspect_ratio,video.time_base,video.extradata_hash]);
  if(video.codec_name==='h264'&&video.extradata_hash){
    const fields=[video.color_primaries,video.color_transfer,video.color_space];
    result.hasAvcColorDescription=fields.some(value=>!!value&&!['unknown','unspecified','reserved'].includes(value));
  }
  if(Number.isFinite(Number(video.nb_frames)))result.frames=Number(video.nb_frames);
  if(Number.isFinite(Number(video.duration)))result.duration=Number(video.duration);
  if(Number.isInteger(video.has_b_frames))result.bFrames=video.has_b_frames;
  if(Number.isFinite(Number(video.start_time)))result.startTime=Number(video.start_time);
  return result;
}

// One adaptive B picture permits a single frame of decode preroll.
export const PREPARED_REORDER = 1;

// The 60 fps VideoToolbox preset used to force a full picture every 2 s.
// Cap the new interval at 5 s and keep a fresh random-access point at every
// independent block. Never change quality, frame order or a legacy profile.
export function preparedMacGop({encoder,width,height,fps}){
  if(encoder?.id!=='h264_videotoolbox'||encoder.hardware!==true||fps!==60||
    !(width>0&&height>0&&width*height<=1920*1080))return;
  const quality=encoder.args?.indexOf('-q:v')??-1;
  if(quality>=0&&encoder.args[quality+1]==='65')return fps*5;
}

export function preparedEncoderArguments(encoder,threads=2,{compact=false,gopFrames=120}={}) {
  // Keep full subpixel motion search. Let x264 decide when a B picture
  // helps instead of imposing a fixed pattern on faces and scrolling text.
  const reordered=compact&&encoder.id==='libx264'&&encoder.hardware===false;
  return [...encoderArguments({...encoder,threads:Math.max(1,Math.min(6,threads,encoder.threads||2))}),'-g',String(gopFrames),
    ...(reordered?['-bf','1','-b-pyramid','none','-flags','+cgop','-b_strategy','1']:['-bf','0']),
    ...(encoder.id==='libx264'?['-sc_threshold','0']:[]),'-pix_fmt','yuv420p','-video_track_timescale','60000','-movie_timescale','60000'];
}

export function preparedVideoClock(info,frames,fps,reorder) {
  return info?.codec==='h264'&&info.videoStreams===1&&!!info.encodingSignature&&
    info.bFrames===reorder&&info.fps===fps&&info.frames===frames&&
    Number.isFinite(info.startTime)&&Math.abs(info.startTime)<=.00001&&
    Number.isFinite(info.duration)&&Math.abs(info.duration-frames/fps)<=.00002;
}

// Foreground CPU checkpoints are never mixed with the preparation cache. Keep
// the regular encoder's quality, B frames and bounded thread budget; each file
// starts its own independently decodable GOP and is only remuxed at the end.
export function checkpointEncoderArguments(encoder) {
  // FFmpeg 8 uses the movie clock for B-frame edit-list durations. Its default
  // 1 kHz clock truncates fractional-frame tails; keep it on the video grid.
  return [...encoderArguments(encoder),'-pix_fmt','yuv420p','-video_track_timescale','60000','-movie_timescale','60000'];
}

export async function detectExportEncoder(run,{platform=process.platform,arch=process.arch,signal,allowSingle=false}={}) {
  const candidates=platform==='darwin'
    ?[{id:'h264_videotoolbox',label:'Apple 硬件加速',args:['-allow_sw','0','-q:v','65']}]
    :hardwareEncoders;
  const retry=[];
  // Try all dual-capable devices first. A busy graphics driver may still
  // have one free encoder. Never repeat a timed-out or slow driver probe.
  for(const sessions of (allowSingle?[2,1]:[2]))for(const candidate of sessions===2?candidates:retry) {
    signal?.throwIfAborted();
    const encoder={...candidate,hardware:true},controller=new AbortController();
    const started=performance.now(),timeout=setTimeout(()=>controller.abort(),sessions===2?8000:2000);
    try {
      // A listed encoder may have no compatible GPU/driver. Encode actual frames,
      // and open two sessions because dual-file export needs both concurrently.
      const output=()=>['-map','0:v:0','-frames:v','8','-an','-pix_fmt','yuv420p',...encoderArguments(encoder),'-f','null','-'];
      const attempt=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
      await run(['-f','lavfi','-i','color=c=black:size=640x360:rate=30',...output(),...(sessions===2?output():[])],{signal:attempt});
      if(!attempt.aborted){
        if(sessions===1)return {...encoder,maxSessions:1};
        // The additional VideoToolbox lanes were only measured on Apple
        // silicon. Other Macs keep the two sessions actually probed here.
        return platform==='darwin'&&arch!=='arm64'?{...encoder,maxSessions:2}:encoder;
      }
    } catch(error) {
      if(sessions===2&&!controller.signal.aborted&&performance.now()-started<2000&&error.code!=='ENOENT')retry.push(candidate);
    }
    finally { clearTimeout(timeout); }
    // A cancelled caller says nothing about the driver's capabilities.
    signal?.throwIfAborted();
  }
  return softwareEncoder();
}

// A long, fixed-cadence overlay can reserve its movie index before copying.
// Only the last remux changes. No encoder or source re-read is required on
// an estimate miss: the verified video blocks and audio are still open.
export function frontIndexBytes(duration,fps,hasAudio,reorder=0) {
  if(!Number.isFinite(duration)||duration<300||![30,60].includes(fps))return 0;
  // A composition-time table may need one eight-byte run per picture.
  const budget=65536+duration*(fps*(reorder?22:14)+(hasAudio?1000:90));
  return budget<=32*1024**2?Math.ceil(budget/65536)*65536:0;
}

export async function writeFrontIndex(media,bytes,run) {
  const operation=media.exportContext?.getStore();
  if(bytes){
    try {
      await run(['-moov_size',String(bytes)]);
      if(operation)operation.frontIndexBytes=bytes;
      return;
    }catch(error){
      media.assertExportActive?.();
      if(media.closed||error.name==='AbortError'||error.code==='EXPORT_CANCELLED'||
        ['ENOSPC','EACCES','EPERM','EIO','EDQUOT'].includes(error.code)||
        !/(?:reserved_moov_size is too small|(?:unrecognized option|option not found).*moov_size)/i.test(error.message))throw error;
      if(operation)operation.indexFallback=true;
    }
  }
  await run(['-movflags','+faststart']);
}
