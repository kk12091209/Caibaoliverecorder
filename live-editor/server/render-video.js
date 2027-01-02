import { cachedVideoIndex } from './cached-video-slice.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { clipDecodeInput } from './export-plan.js';
import { mediaFailure } from './media-retry.js';
import { renderAss } from './dense-ass.js';
import { giftArtwork, giftSubtitles } from './gift-render.js';
import { giftRange } from '../shared/gift-layout.js';
import { preparedVideoClock, preparedEncoderArguments, videoGeometryFilter } from './export-encoding.js';
import { danmakuAssSize } from './danmaku-font.js';
import { danmakuGeometry } from '../shared/danmaku-style.js';
import { linkmicAss } from './linkmic.js';
import { avatarFilter, radioBackdropFilter } from './linkmic-avatars.js';
import { hasLinkmicOverlay } from '../shared/linkmic-labels.js';
import { liveBlockSeconds, livePictureFits } from './render-live-state.js';
import { originalRecordingStyle, blockCameraEvents } from '../shared/recording-style.js';
import { recordingLayoutFilter } from './recording-layout.js';
import { seamFramePhase, frameSpan } from './render-timeline.js';
import { visibleComments, assertRenderActive } from './render-layout.js';

export async function renderVideo(pipeline, plan,source,from,to,file,options={}) {
  try{return (await pipeline.renderSequence(plan,source,[{from,to,file}],options))[0];}
  catch(error){
    if(error.giftStripFailed&&!options.disableGiftStrip){
      pipeline.media.assertExportActive?.();assertRenderActive(options.signal);
      // Optional FFmpeg filters may be absent in a custom build.
      return pipeline.renderVideo(plan,source,from,to,file,{...options,disableGiftStrip:true});
    }
    // A short hardware output can occur after a host suspend. Reopen
    // only this interval from its sealed source. Never accept the damaged
    // video, pad missing pictures or mix encoder profiles. The ordinary
    // batch and software fallbacks remain available if the repair fails.
    if(error.shortHardwareFrames){
      const m=pipeline.media,op=m.exportContext?.getStore();
      if(op?.route==='prepared-v9'&&!op.frameRepairAttempt&&!m.closed&&!m.isRecording?.()&&
         source.closed===2&&plan.fullExport&&!plan.live&&!plan.preparing&&!options.background&&
         !options.assisted&&!plan.cleanVideo&&!plan.cpuCheckpoints&&!options.cleanRepair&&
         to-from>=2&&to-from<=60.001&&(options.readTo==null||options.readTo>=to)){
        m.assertExportActive?.();assertRenderActive(options.signal);
        op.frameRepairAttempt=true;
        const info=await renderSlices(pipeline,plan,source,from,to,file,options,error);
        op.frameRepairSeconds=info.duration;op.shortFrames=error.shortHardwareFrames;
        return info;
      }
    }
    // An oversized artwork graph is local to this interval, never evidence
    // that the encoder failed. Keep the parent cache key and both neighbors.
    if(!plan.gifts||plan.cleanVideo||error.code!=='EXPORT_OVERLAY_EXPRESSION'||to-from<=2)throw error;
    pipeline.media.assertExportActive?.();assertRenderActive(options.signal);
    if(pipeline.media.closed)throw error;
    return renderSlices(pipeline,plan,source,from,to,file,options);
  }
}

async function renderSlices(pipeline,plan,source,from,to,file,options,shortOutput) {
  const m=pipeline.media,fps=plan.profile.fps,span=frameSpan(from,to,fps);
  const cut=span.from+Math.floor(span.frames/2)/fps;
  const operation=m.exportContext?.getStore();
  if(operation)operation.splits=(operation.splits||0)+1;
  const work=await m.temporaryDirectory('bili-export-',plan.id);
  const files=[path.join(work,'a.mp4'),path.join(work,'b.mp4')];
  try{
    const first=await pipeline.renderVideo(plan,source,from,cut,files[0],options);
    m.assertExportActive?.();assertRenderActive(options.signal);
    if(shortOutput&&m.isRecording?.())throw shortOutput;
    const second=await pipeline.renderVideo(plan,source,cut,to,files[1],options);
    if(!first.encodingSignature||first.encodingSignature!==second.encodingSignature||
       shortOutput&&first.encodingSignature!==shortOutput.shortFrameSignature)
      throw shortOutput??Object.assign(new Error('礼物分段的编码信息不同。'),{code:'PREP_INCOMPATIBLE'});
    const list="ffconcat version 1.0\nfile a.mp4\nduration "+frameSpan(from,cut,fps).duration+"\nfile b.mp4\n";
    await fs.writeFile(path.join(work,'slices.txt'),list);
    await m.process(['-copyts','-f','concat','-safe','1','-auto_convert','0','-i','slices.txt','-map','0:v:0','-an',
      '-c:v','copy','-video_track_timescale','60000','-movie_timescale','60000',
      ...(shortOutput&&options.streamable?['-movflags','+faststart']:[]),'-y',file],
    {cwd:work,signal:options.signal,background:options.background,stage:'mux'});
    const info=await m.probe(file,options);
    if(info.frames!==span.frames||info.audioStreams!==0||info.encodingSignature!==first.encodingSignature||
       !Number.isFinite(info.startTime)||Math.abs(info.startTime)>.00001||
       !Number.isFinite(info.duration)||Math.abs(info.duration-span.duration)>.00002)
      throw shortOutput??Object.assign(new Error('礼物分段合并后帧数、时长或编码不一致。'),{code:'PREP_INCOMPATIBLE'});
    if(shortOutput){
      const packets=await m.probePackets(file,{signal:options.signal});
      const index=cachedVideoIndex(info,packets,fps);
      if(!index?.keys.includes(Math.floor(span.frames/2)))throw shortOutput;
      m.assertExportActive?.();assertRenderActive(options.signal);
    }
    pipeline.encodedInfo.set(file,info);return info;
  }finally{
    for(const piece of files)pipeline.encodedInfo.delete(piece);
    await m.temporaryWorkspaces.finish(work);
  }
}

export async function renderSequence(pipeline, plan,source,parts,options={}) {
  const m=pipeline.media,fps=plan.profile.fps,spans=parts.map(p=>frameSpan(p.from,p.to,fps));
  const span=frameSpan(parts[0].from,parts.at(-1).to,fps);
  if(!span.frames||spans.some(s=>!s.frames))throw new Error('选段不足一帧。');
  const sourceInfo=source.id===plan.sources[0].id?plan.info:await m.probeSource(source,span.from,{...options,...(plan.live?{fresh:true}:{})});
  if(!livePictureFits(plan.live?.pace,sourceInfo,plan.profile))
    throw Object.assign(new Error('新来源的画面超出录制时处理预算。'),{code:'PREP_PICTURE_BUDGET'});
  const readTo=Math.min(span.to,options.readTo??span.to);
  const input=clipDecodeInput(pipeline.store,plan.sources,[{source,from:span.from,to:readTo}],sourceInfo);
  const {base}=input;
  const workDir=await m.temporaryDirectory('bili-export-',plan.id);
  try {
    assertRenderActive(options.signal);
    const events=plan.cleanVideo?[]:visibleComments(plan.layout,plan.snapshot,span.from,span.to);
    const fontDirectory=plan.cleanVideo?null:await m.fonts.stage(plan.font,workDir);
    const fonts=fontDirectory?':fontsdir='+fontDirectory:'';
    const {width,height,danmakuStyle}=plan.profile;
    const gifts=plan.cleanVideo?null:plan.gifts;
    const window={from:span.from,to:span.to,fps:options.disableGiftStrip?undefined:fps,fontScale:gifts?.style.appearanceVersion?danmakuAssSize(1,plan.font):1};
    const lettering=gifts?giftSubtitles(gifts.track,width,height,gifts.style,window):'';
    const artwork=gifts?await giftArtwork(gifts.track,gifts.icons,width,height,gifts.style,workDir,window):'';
    // Image-backed Super Chats need a lettering pass above the image. The
    // common icon-only case uses one libass pass for chat and gift text.
    const top=lettering&&giftRange(gifts.track,span.from,span.to).some(segment=>segment.items.some(item=>
      item.entry.type==='sc'&&(gifts.style.backgroundKey||gifts.style.tiers?.[item.tier]?.background)));
    if(top)await fs.writeFile(path.join(workDir,'gift.ass'),pipeline.assText([],width,height,plan.font,danmakuStyle)+lettering);
    const subtitles=events.length||(!top&&lettering);
    if(subtitles)await fs.writeFile(path.join(workDir,'part-0.ass'),pipeline.assText(events,width,height,plan.font,danmakuStyle)+(top?'':lettering));
    const geometry=recordingLayoutFilter(blockCameraEvents(plan.cameraEvents,source.id,span.from,span.to),plan.recordingStyle??originalRecordingStyle(),plan.profile.width,plan.profile.height,
      {sourceWidth:sourceInfo.width,sourceHeight:sourceInfo.height,from:span.from,to:span.to,fallback:videoGeometryFilter(sourceInfo,plan.profile.width,plan.profile.height)||'null'});
    const labels=(plan.linkmicEvents||[]).filter(e=>e.source===source.id&&e.time<span.to&&e.end>span.from&&hasLinkmicOverlay(e));
    const backdrop=radioBackdropFilter(labels,{from:span.from,to:span.to});
    if(labels.length)await fs.writeFile(path.join(workDir,'names.ass'),linkmicAss(labels,plan.profile.width,plan.profile.height,{from:span.from,to:span.to,sourceWidth:sourceInfo.width,sourceHeight:sourceInfo.height}));
    const cards=await avatarFilter(pipeline.store,labels,plan.profile.width,plan.profile.height,workDir,{from:span.from,to:span.to,sourceWidth:sourceInfo.width,sourceHeight:sourceInfo.height});
    const phase=seamFramePhase(plan.sources,source,fps);
    const phasing=Math.abs(phase)>.000001?[`settb=AVTB`,`setpts=PTS+(${phase})/TB`]:[];
    const before=[`setpts=PTS+${base}/TB`,geometry,backdrop,...phasing,'format=yuv420p',`tpad=stop_mode=clone:stop_duration=${plan.cleanVideo?Math.max(.1,2/fps):.1}`,`fps=fps=${fps}:start_time=${span.from}:round=near`].filter(Boolean).join(',');
    const ass=subtitles?'ass=part-0.ass'+fonts:'';
    const after=[cards,labels.length?'ass=names.ass':'',`trim=start=${span.from}:end=${span.to}`,'setpts=PTS-STARTPTS'].filter(Boolean).join(',');
    const chain=[before,ass,artwork,top?'ass=gift.ass'+fonts:'',after].filter(Boolean).join(',');
    const pace=plan.live?.pace;
    const threads=String(options.assisted||pace?1:m.idlePolicy?.threads||2);
    // Limit only input and filter scheduling. Do not change the output
    // encoder arguments or the key used for the post-stop cache lookup.
    const inputRate=pace?['-readrate',String(pace.readRate)]:[];
    let frames=0;const cuts=spans.slice(0,-1).map(s=>(frames+=s.frames));
    // These are local intermediate blocks, read by seeking. Faststart only
    // belongs on the final user MP4; moving every block's mdat adds I/O.
    const reorder=plan.profile.reorderFrames||0;
    // Small AVC sources without input reordering can feed x264 from
    // one decoder. Leave filter and encoder thread budgets unchanged.
    const simpleInput=reorder&&sourceInfo.codec==='h264'&&sourceInfo.pixelFormat==='yuv420p'&&
      sourceInfo.bFrames===0&&sourceInfo.fps<=30&&sourceInfo.width*sourceInfo.height<=1280*720&&width*height<=1280*720;
    // x264 omits decode preroll on a standalone single-frame clip.
    // Restore only that missing DTS lead in encoder ticks. The segment
    // muxer must also leave the first block's negative DTS untouched.
    const tiny=reorder&&span.frames<=reorder?['-bsf:v','setts=pts=PTS:dts=N-'+reorder]:[];
    const output=parts.length===1?[...tiny,...(options.streamable?['-movflags','+faststart']:[]),'-y',parts[0].file]:
      [...(reorder?['-avoid_negative_ts','disabled']:[]),'-force_key_frames',cuts.map(n=>String(n/fps)).join(','),'-f','segment','-segment_frames',cuts.join(','),'-reset_timestamps','1',
        '-segment_format','mp4','-segment_format_options','video_track_timescale=60000:movie_timescale=60000','-y','sequence-%d.mp4'];
    const parallel=ass && !lettering && !artwork && plan.profile.encoder?.hardware && !plan.live && !plan.automatic && source.closed===2 &&
      !labels.length && geometry==='null' && sourceInfo.pixelFormat==='yuv420p' && !phasing.length;
    const simpleGift=!!(artwork&&lettering&&!top&&source.closed===2&&!plan.live&&(plan.preparing||plan.fullExport)&&
      !labels.length&&geometry==='null'&&!phasing.length&&sourceInfo.pixelFormat==='yuv420p');
    const spec=parallel ? {before,ass,after,events,from:span.from,to:span.to,fps,signal:options.signal,
      fullSource:plan.fullExport && !options.background ? sourceInfo : undefined,
      encoder:plan.profile.encoder,width:plan.profile.width,height:plan.profile.height,
      size:danmakuGeometry(plan.profile.height,plan.profile.danmakuStyle).size}
      : simpleGift?{giftLayer:true,fullSource:sourceInfo,encoder:plan.profile.encoder,width,height,fps,signal:options.signal}:null;
    const encode=(graph,parallelAss,assTool)=>{
      assertRenderActive(options.signal);
      const filters=graph ? [...graph,'-map','[danmaku]','-an'] : ['-map','0:v:0','-an','-filter_threads',threads,'-vf',chain];
      const timing=m.exportContext?.getStore()||m.preparationContext?.getStore();
      if(assTool&&simpleGift&&timing)timing.iconRendererCalls=(timing.iconRendererCalls||0)+1;
      // Only a whole unit has a useful completion estimate. A repaired
      // window or a split gift overlay is not the end of its parent.
      const whole=plan.live&&timing?.onLiveFrames&&parts.length===1&&
        span.duration===liveBlockSeconds(plan.live.pace,pipeline.blockSeconds,plan.live.blockSeconds===30);
      const onFrame=whole?frames=>timing.onLiveFrames(frames,span.frames):undefined;
      // A half-second progress interval can miss the last usable sample
      // before stop. Only paced live CPU work needs more frequent reports.
      const report=whole&&pace?.mode==='software'?['-stats_period','0.1']:[];
      // A 6x live catch-up has less room for encoder latency. The prepared
      // profile sets a maximum interval. Earlier keyframes are valid, and
      // cuts still use the actual packet index. Never mutate the shared
      // profile or the cache identity when the live scheduler changes speed.
      const catchUp=plan.profile.gopFrames&&plan.live?.catchUp&&pace?.mode==='hardware'&&pace.readRate>4;
      const args=catchUp?preparedEncoderArguments(plan.profile.encoder):plan.profile.arguments;
      if(timing?.onLiveFrames)timing.onLiveFrames(0,span.frames);
      return m.processExportVideo(['-copyts','-fflags','+genpts','-threads',simpleInput?'1':threads,...inputRate,...report,'-f','flv','-i','pipe:0',...filters,
        ...(options.assisted?.arguments??args),'-frames:v',String(span.frames),'-r',String(fps),...output],
      {cwd:workDir,parallelAss,assTool,onFrame,input:input.open(options.signal),signal:options.signal,background:options.background,stage:options.cleanRepair?'clean':'render'});
    };
    const render=options.assisted?encode(undefined,undefined,options.assisted.tool):renderAss(m,spec,encode);
    await render.catch(error=>{
      if(artwork.startsWith('null[base0];')&&!m.closed&&!options.signal?.aborted&&mediaFailure(error)==='stop'&&
        !['MEDIA_STALLED','EXPORT_CANCELLED','PREP_CANCELLED','ABORT_ERR'].includes(error.code)&&error.name!=='AbortError')error.giftStripFailed=true;
      throw error;
    });
    assertRenderActive(options.signal);
    const infos=[];let signature;
    for(let i=0;i<parts.length;i++){
      const file=parts.length===1?parts[i].file:path.join(workDir,`sequence-${i}.mp4`),info=await m.probe(file,options);
      const invalidClock=reorder?!preparedVideoClock(info,spans[i].frames,fps,reorder):
        (parts.length>1||plan.cpuCheckpoints||plan.live?.pace)&&(!Number.isFinite(info.startTime)||Math.abs(info.startTime)>.00001||!Number.isFinite(info.duration)||Math.abs(info.duration-spans[i].duration)>.00002);
      if(info.codec!=='h264'||info.audioStreams!==0||info.frames!==spans[i].frames||!info.encodingSignature||signature&&signature!==info.encodingSignature||invalidClock||
        (parts.length>1||plan.live?.pace)&&info.bFrames!==reorder){
        const failure=new Error('连续分块视频的帧数、时间或编码信息不完整。'+JSON.stringify({block:i,expected:spans[i],actual:info}));
        const missing=spans[i].frames-info.frames;
        if(parts.length===1&&plan.profile.encoder?.id==='h264_videotoolbox'&&plan.profile.encoder.hardware&&
           !reorder&&info.bFrames===0&&info.codec==='h264'&&info.videoStreams===1&&info.audioStreams===0&&
           info.width===width&&info.height===height&&info.fps===fps&&info.encodingSignature&&
           Number.isSafeInteger(info.frames)&&missing>0&&missing<=Math.ceil(fps/4)&&
           Number.isFinite(info.startTime)&&Math.abs(info.startTime)<=.00001&&
           Number.isFinite(info.duration)&&Math.abs(info.duration-spans[i].duration)<=.00002){
          failure.shortHardwareFrames=missing;
          failure.shortFrameSignature=info.encodingSignature;
        }
        throw failure;
      }
      signature=info.encodingSignature;infos.push(info);
    }
    for(let i=0;i<parts.length;i++){
      if(parts.length>1)await fs.rename(path.join(workDir,`sequence-${i}.mp4`),parts[i].file);
      pipeline.encodedInfo.set(parts[i].file,infos[i]);
    }
    return infos;
  }finally{await m.temporaryWorkspaces.finish(workDir);}
}
