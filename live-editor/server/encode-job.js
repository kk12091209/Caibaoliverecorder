import { renderAss } from './dense-ass.js';
import fs from 'node:fs/promises';
import { danmakuAssSize } from './danmaku-font.js';
import path from 'node:path';
import { sourceStream, seekBase } from './source-stream.js';
import { sameOriginalVideo } from './source-tracks.js';
import { sourceExportPlan, copyOriginal, clipDecodeInput, exportPictureSize } from './export-plan.js';
import { clipFile } from './output-names.js';
import { encoderArguments, videoGeometryFilter, canCopyFullSource } from './export-encoding.js';
import { visibleComments, presentationSegments, seamFramePhase, frameSpan, DANMAKU_MOTION_VERSION, hashRender, commentSignature } from './render-plan.js';
import { danmakuGeometry, assOpacity, normalizedDanmakuStyle, danmakuDuration } from '../shared/danmaku-style.js';
import { originalRecordingStyle, blockCameraEvents } from '../shared/recording-style.js';
import { recordingLayoutFilter } from './recording-layout.js';
import { chatRate } from './chat-rules.js';
import { scrollingTracks, danmakuText } from '../shared/danmaku-tracks.js';
import { linkmicAss } from './linkmic.js';
import { avatarBudgetExceeded, avatarFilter, radioBackdropFilter } from './linkmic-avatars.js';
import { hasLinkmicOverlay, isRadioStage } from '../shared/linkmic-labels.js';
import { mediaFailure } from './media-retry.js';
import { giftAss } from './gifts.js';
import { legacyCommentPlacement } from './render-layout.js';
import { giftTrack as createGiftTrack } from './gift-export.js';
import { giftArtwork, giftSubtitles } from './gift-render.js';
import { giftIconFilter } from './gift-icons.js';

export function presentationClock(sources,source,start,end,base,rate,{danmaku=false}={}) {
  const span=frameSpan(start,end,rate),phase=seamFramePhase(sources,source,rate);
  // fps sets TB to 1/rate. Subtracting a non-frame-aligned keyframe there
  // would shift the entire subtitle clock by up to one frame at a seam.
  return `settb=AVTB,setpts=PTS+(${base+phase})/TB,tpad=stop_mode=clone:stop_duration=0.2,fps=fps=${rate}:start_time=${span.from}:round=near,trim=start=${span.from}:end=${span.to},${danmaku?'settb=AVTB,':''}setpts=PTS-${base}/TB`;
}

const assDigits = Array.from({length: 100}, (_, n) => String(n).padStart(2, '0'));
const pad = value => assDigits[value] ?? String(value).padStart(2, '0');
const assHex = Array.from({length: 256}, (_, n) => n.toString(16).toUpperCase().padStart(2, '0'));
function assTime(centiseconds) {
  const seconds=Math.floor(centiseconds/100);
  return `${Math.floor(seconds/3600)}:${pad(Math.floor(seconds/60)%60)}:${pad(seconds%60)}.${pad(centiseconds%100)}`;
}
export function assText(messages, width = 1280, height = 720, font = null, style,highlightStyle) {
  const geometry=danmakuGeometry(height,style),{size,lineHeight,top,lanes:laneCount}=geometry,alpha=assOpacity(style),shadowAlpha=assOpacity(style,128);
  const clip=geometry.clipTop>0||geometry.clipBottom<height?`\\clip(0,${Math.ceil(geometry.clipTop)},${width},${Math.floor(geometry.clipBottom)})`:'';
  const head = `[Script Info]\nScriptType: v4.00+\nPlayResX: ${width}\nPlayResY: ${height}\nWrapStyle: 2\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,${font?.family||'Microsoft YaHei'},${danmakuAssSize(size,font)},&H${alpha}FFFFFF,&H${alpha}FFFFFF,&H${alpha}111111,&H${shadowAlpha}000000,${font?.bold?-1:0},${font?.italic?-1:0},0,0,100,100,0,0,1,1.5,0,7,20,20,20,1\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
  const planned=messages.every(m=>Number.isInteger(m.lane)&&m.lane>=0&&m.lane<laneCount&&Number.isFinite(m.textWidth)&&m.textWidth>0)?messages:scrollingTracks(messages,{width,height,...geometry,duration:danmakuDuration(style),font,highlightStyle});
  return head + planned.map(m => {
    const seconds=Number.isFinite(m.end)?m.end-m.time:danmakuDuration(style);
    // Dialogue times have centisecond precision, but move offsets are in ms.
    // Enclose the complete motion without rounding its endpoints to 10 ms.
    const startMs=Math.max(0,Math.round(m.time*1000)),endMs=Math.round((m.time+seconds)*1000);
    if(endMs<=startMs)return '';
    const startCs=Math.floor(startMs/10),endCs=Math.ceil(endMs/10);
    const lane=m.lane,content=danmakuText(m.text),xEnd=-m.textWidth,y=Number.isFinite(m.y)?m.y:top+lane*lineHeight;
    const delay=m.entryDelay||0,elapsed=Math.max(0,-m.time),speed=(width+m.textWidth)/(seconds-delay);
    const startX=width-Math.max(0,elapsed-delay)*speed;
    const t1=Math.max(0,Math.round((m.time+delay)*1000)-startCs*10),t2=endMs-startCs*10;
    const movement=delay||t1||t2%10?`,${t1},${t2}`:'';
    const highlighted=m.highlighted===true,color=Number.isFinite(m.renderColor)?m.renderColor:16777215;
    const bgr=highlighted ? assHex[color&255]+assHex[color>>8&255]+assHex[color>>16&255] : '';
    const decoration=`${Number.isFinite(m.fontSize)?'\\fs'+danmakuAssSize(m.fontSize,font):''}${highlighted?'\\1c&H'+bgr+'&':''}`;
    return `Dialogue: 0,${assTime(startCs)},${assTime(endCs)},Default,,0,0,0,,{\\move(${startX},${y},${xEnd},${y}${movement})${clip}${decoration}}${content}\n`;
  }).join('');
}


export async function encodeConnectedClip(media, plan,info,encoder,workDir,file,{withAudio=true,videoFilter}={}) {
  const width=Math.max(2,Math.floor(info.width/2)*2),height=Math.max(2,Math.floor(info.height/2)*2);
  // FLV's millisecond clock jitters around nominal frame boundaries. Snap only
  // that rounding noise. A genuinely irregular frame or gap keeps its PTS.
  const elapsed='(PTS-STARTPTS)',tick=`round(${elapsed}*TB*${info.fps})/(${info.fps}*TB)`;
  // Keep true PTS near either endpoint: millisecond clock noise cannot
  // move an included last frame outside the half-open selection.
  const end=plan.start+plan.duration;
  const frameClock=`settb=1/60000,setpts='if(between(T,${plan.start+.0015},${end-.0015})*lte(abs(${tick}-${elapsed})*TB,0.0015),STARTPTS+${tick},PTS)'`;
  const filter=[`trim=start=${plan.start}:end=${end}`,videoFilter??videoGeometryFilter(info,width,height),frameClock].filter(Boolean).join(',');
  try{
    await media.processExportVideo([
      '-copyts','-threads','2','-f','flv','-i','pipe:0','-ss',String(plan.start),'-t',String(plan.duration),
      '-map','0:v:0','-vf',filter,...encoderArguments(encoder),'-pix_fmt','yuv420p','-enc_time_base:v','1:60000','-video_track_timescale','60000','-movie_timescale','60000','-fps_mode','passthrough',
      ...(withAudio?['-map','0:a:0?',...(info.audioStreams&&plan.singleSource?['-af','aresample=async=1:first_pts=0']:[]),'-c:a','aac','-b:a','192k']:['-an']),'-movflags','+faststart','-y',file
    ],{cwd:workDir,input:plan.open(),stage:'render'});
  }catch(error){
    if(encoder.hardware)error.hardwareEncoderFailure=true;
    throw error;
  }
  // An interval shorter than the spacing of two pictures may contain only
  // audio. Verify that FFmpeg actually wrote a video track before publishing.
  if(plan.duration<2/info.fps)await media.probe(path.join(workDir,file));
}

function rangeLabels(labels,start,end,labelPadding) {
  return labels.filter(event=>event.time<end&&event.end>start).map(event=>{
    if(!labelPadding||!isRadioStage(event))return event;
    // A split clip keeps a fixed frame count. FFmpeg may use the last
    // source frame to fill its boundary slot, even on the faster output.
    return {...event,time:event.time<=start?Math.min(event.time,start-labelPadding):event.time,
      end:event.end>=end?Math.max(event.end,end+labelPadding):event.end};
  });
}

async function concatParts(media,workDir,parts,withComments) {
  const list=withComments ? 'concat-danmaku.txt' : 'concat.txt';
  const output=withComments ? 'final-danmaku.mp4' : 'final.mp4';
  const entries=parts.map(part=>{
    const name=withComments ? part.replace('.mp4','-danmaku.mp4') : part;
    return "file '"+name+"'";
  });
  await fs.writeFile(path.join(workDir,list),entries.join('\n'));
  await media.process(['-f','concat','-safe','1','-i',list,'-c','copy','-movflags','+faststart','-y',output],{cwd:workDir});
}

export async function encodeJob(media, job,encoder,prepared={}) {
  if(job.autoPost&&!encoder.hardware)encoder={...encoder,threads:Math.min(2,encoder.threads)};
  if(!media.store.session(job.session))throw new Error('素材不存在或已删除。');
  const sources=media.store.sources(job.session), excluded=new Set(job.excluded), parts=[];
  const sourcePlan=prepared.sourcePlan??await sourceExportPlan(media,job,sources);
  const {segments,cleanFps}=sourcePlan;
  // One source can supply both outputs in the ordinary split filter below,
  // including B-frame preroll. Only a join needs a separate clean decoder.
  const connected=job.mode==='dual'&&segments.length===1?null:media.connectedCleanClip(job,sources,segments,sourcePlan.entries[0]?.info);
  const connectedDual=!!connected&&job.mode==='dual';
  // When the clean clip has its own continuous decoder, render only the
  // overlay segments in the ordinary loop. Both files use the same audio.
  const dual=job.mode==='dual'&&!connectedDual,bakedOnly=job.mode==='danmaku'||connectedDual;
  job.output??=await media.reserveOutput(job,media.store.session(job.session),sources);
  Object.assign(job.output,{namingVersion:2,sidecars:false});
  if(dual||bakedOnly)job.output.danmakuFile=clipFile(job.output.file,'danmaku');
  else delete job.output.danmakuFile;
  const output=job.mode==='danmaku'?clipFile(job.output.file,'danmaku'):job.output.file;
  const first=segments[0]?.source;if(!first)throw new Error('选段中没有已录制的画面。');
  const info=sourcePlan.entries[0].info;
  const {width,height}=exportPictureSize(info,sources,job.linkmicEvents,job.ranges);
  const layoutFont=job.font?.id?await media.fonts.selection(job.font.id):job.font;
  const chatLayout=dual||bakedOnly?await media.renderer.layout(job.session,undefined,job.danmakuPerSecond??chatRate(media.store),{width,height,style:job.danmakuStyle,font:layoutFont,highlightStyle:job.highlightStyle,highlighted:job.highlighted||[],messageEdits:job.messageEdits||{},customMessages:job.customMessages||[],legacyPlacement:legacyCommentPlacement(job)}):null;
  const giftTrack=createGiftTrack(job,sources,width,height);
  const joined=segments.some((part,i)=>part.seamEnd&&part.seamEnd.next===segments[i+1]?.source.id);
  const trimMixedClip=job.scope==='clips'&&!joined&&sourcePlan.entries.some(entry=>entry.info.fps!==cleanFps);
  // On the regular path these cache-route fields must stay absent. Timing
  // still reports zero reuse, including after a failed prepared attempt.
  delete job.reusedVideoSeconds;
  delete job.renderedVideoSeconds;
  delete job.preparedBlocks;
  const profile=[width,height,!!prepared.disableStreamCopy,...(connectedDual?['connected-dual']:[]),...(bakedOnly||dual?[danmakuAssSize(1,layoutFont)]:[])];
  if(bakedOnly||dual)profile.push({danmakuMotion:DANMAKU_MOTION_VERSION});
  if(trimMixedClip||(!bakedOnly&&cleanFps!==info.fps))profile.push({cleanFps,trimMixedClip});
  const checkpoint=await media.exportWorkspace(job,{route:'regular-v1',encoder,profile,comments:commentSignature(chatLayout||[]),segments});
  const workDir=checkpoint.directory;
  try {
    if(job.mode==='clean'&&sourcePlan.canCopyOriginal&&(segments.length>1||sourcePlan.entries[0].wholeFromSource||sourcePlan.entries[0].preserveAspect)){
      await checkpoint.run('original',()=>copyOriginal(media,sourcePlan,workDir),['final.mp4']);
      job.cleanStreamCopy=true;job.audioStreamCopy=sourcePlan.entries[0].info.audioStreams===1;
      return await media.publishFiles(job,workDir,[{temporary:'final.mp4',file:output}]);
    }
    if(connected){
      const file=connectedDual?'connected-clean-video.mp4':'final.mp4';
      await checkpoint.run('connected-clip',()=>media.encodeConnectedClip(connected,info,encoder,workDir,file,{withAudio:!connectedDual}),[file]);
      if(!connectedDual)return await media.publishFiles(job,workDir,[{temporary:file,file:output}]);
    }
    const fontDirectory=await media.fonts.stage(job.font,workDir);
    // Gift overlays, live clips and cache fallback use this renderer. Render
    // each source's video on its presentation clock, then attach audio cut on
    // its own clock once. Per-source AAC encoders would add priming at the seam.
    const videoSegments=joined?presentationSegments(segments):segments;
    const primaryFiles=[],bakedFiles=[];
    let outputOffset=0;
    const totalDuration=segments.reduce((sum,segment)=>sum+segment.to-segment.from,0),singlePart=!joined&&segments.length===1;
    for(const {source,from,to} of videoSegments) {
      const number=parts.length,out=singlePart?'final.mp4':`part-${number}.mp4`;
      const bakedOut=singlePart?'final-danmaku.mp4':`part-${number}-danmaku.mp4`;
      const sourceInfo=source.id===first.id?info:await media.probeSource(source,from);
      const base=seekBase(media.store,source.id,from);
      if(base===undefined)throw new Error('选段没有可用关键帧。');
      const fps=normalizedDanmakuStyle(job.danmakuStyle).fps;
      const labels=(job.linkmicEvents||[]).filter(event=>event.source===source.id&&hasLinkmicOverlay(event)&&event.time<to&&event.end>from);
      const entry=sourcePlan.entries[0];
      const whole=!prepared.disableStreamCopy&&singlePart&&job.scope==='full'&&Math.abs(base-from)<.001;
      const compatibleFull=whole&&sourcePlan.canCopyStreams&&canCopyFullSource(job,sources,sourceInfo,base,{keepUnspecifiedAspect:entry.preserveAspect||labels.some(isRadioStage)});
      let copyClean=!bakedOnly&&!labels.length&&compatibleFull&&sourcePlan.canCopyOriginal;
      let copyAudio=whole&&(compatibleFull||entry.checkedAudio&&sourcePlan.canCopyAudio)&&sourceInfo.audioStreams===1&&sourceInfo.audioCodec==='aac'&&!job.audioStreamCopyFallback;
      const splitKey=hashRender([source.id,from,to]);
      const frameCount=(start,end,rate)=>joined?frameSpan(start,end,rate).frames:Math.round((end-from)*rate)-Math.round((start-from)*rate);
      let lastProgress=0;
      const renderRange=async({from:start,to:end,out,bakedOut,videoOnly=false,stem,writeClean=!bakedOnly,writeDanmaku=dual||bakedOnly,holdRadioEdges=false})=>{
        const clipInput=job.scope==='clips'&&sourceInfo.bFrames!==0?clipDecodeInput(media.store,sources,[{source,from:start,to:end}],sourceInfo):null;
        const base=clipInput?.base??seekBase(media.store,source.id,start);
        if(base===undefined)throw new Error('选段没有可用关键帧。');
        const subFile=`${stem}.ass`,labelFile=`names-${stem}.ass`;
        const labelPadding=holdRadioEdges?1/Math.min(cleanFps,fps):0;
        const shownLabels=rangeLabels(labels,start,end,labelPadding);
        let messages, ass='',giftText='';
        if(writeDanmaku) {
          messages=visibleComments(chatLayout,{excluded,filterLottery:job.filterLottery!==false},start,end);
          // ASS uses the input clock, which starts at the preceding keyframe.
          const window={base,from:start,to:end,fontScale:job.giftStyle?.appearanceVersion?danmakuAssSize(1,layoutFont):1};
          const gifts=giftTrack ? giftSubtitles(giftTrack,width,height,job.giftStyle,window)
            : giftAss(job.gifts||[],width,height,window);
          if(messages.length || gifts || sourceInfo.pixelFormat!=='yuv420p' || shownLabels.length || job.gifts?.length) {
            const timed=base===0 ? messages : messages.map(m=>({...m,time:m.time-base,end:m.end-base}));
            const fonts=fontDirectory?':fontsdir='+fontDirectory:'';
            // Image-backed cards sit above danmaku but below the gift lettering.
            if(gifts&&giftTrack&&(job.giftStyle.backgroundKey||Object.values(job.giftStyle.tiers??{}).some(t=>t.background))){
              const file=`gifts-${stem}.ass`;
              await fs.writeFile(path.join(workDir,file),assText([],width,height,layoutFont,job.danmakuStyle)+gifts);
              giftText=`ass=${file}${fonts}`;
            }
            await fs.writeFile(path.join(workDir,subFile),assText(timed,width,height,layoutFont,job.danmakuStyle)+(giftText?'':gifts));
            ass=`ass=${subFile}${fonts}`;
          }
        }
        const cameraEvents=blockCameraEvents(job.cameraEvents,source.id,start,end);
        const geometry=recordingLayoutFilter(cameraEvents,job.recordingStyle??originalRecordingStyle(),width,height,
          {sourceWidth:sourceInfo.width,sourceHeight:sourceInfo.height,base,from:start,to:end,fallback:videoGeometryFilter(sourceInfo,width,height)||'null'});
        // Apply the selection on the source clock before resampling; a nearby
        // outside frame must not be chosen for the first or last output slot.
        const cardOptions={base,from:start-labelPadding,to:end+labelPadding,sourceWidth:sourceInfo.width,sourceHeight:sourceInfo.height};
        const filter=[trimMixedClip?`trim=start=${Math.max(0,start-base)}:end=${end-base}`:'',geometry||'null',
          radioBackdropFilter(shownLabels,cardOptions)].filter(Boolean).join(',');
        if(shownLabels.length)await fs.writeFile(path.join(workDir,labelFile),linkmicAss(shownLabels,width,height,cardOptions));
        const withNames=async prefix=>[await avatarFilter(media.store,shownLabels,width,height,workDir,{...cardOptions,prefix}),shownLabels.length?`ass=${labelFile}`:''].filter(Boolean).join(',');
        const both=writeClean&&writeDanmaku;
        const labelFilter=await withNames('cleanmic'),danmakuLabelFilter=both?await withNames('danmic'):labelFilter;
        const giftWindow={base,from:start,to:end};
        const giftFilter=giftTrack ? await giftArtwork(giftTrack,job.giftIcons,width,height,job.giftStyle,workDir,giftWindow)
          : await giftIconFilter(job.gifts||[],job.giftIcons,width,height,workDir,giftWindow);
        const padding=videoOnly&&!joined?',tpad=stop_mode=clone:stop_duration=0.2':'';
        const exactClean=clipInput&&singlePart&&!videoOnly&&!bakedOnly;
        const cleanTrim=exactClean?`trim=start=${start-base}:end=${end-base}`:'';
        const cleanClock=joined&&writeClean?presentationClock(sources,source,start,end,base,cleanFps):'';
        const bakedClock=joined?presentationClock(sources,source,start,end,base,fps,{danmaku:true}):`fps=${fps}`;
        const finish=joined?',setpts=PTS-STARTPTS':padding;
        // Decode from the keyframe and sample on the original fps grid.
        // Skip subtitle compositing on discarded preroll, retaining two
        // frames before the output seek to cover fractional boundaries.
        const skip=job.scope==='clips' && singlePart && source.closed===2 && ass &&
          sourceInfo.codec==='h264' && sourceInfo.pixelFormat==='yuv420p' && !source.seamToNext &&
          !sources.some(s=>s.seamToNext?.next===source.id) &&
          !videoOnly && !shownLabels.length && !job.gifts?.length && filter==='null' &&
          start-base>=.5 && messages.some(m=>m.time<start-2/fps)
          ? 'trim=start='+Math.max(0,start-base-2/fps) : '';
        const subtitleClock=skip ? bakedClock+','+skip : bakedClock;
        // A short overlay can finish before a second decode thread repays
        // the extra queued frames. Keep the usual decoder for other inputs.
        const decodeThreads=skip && both && encoder.id==='h264_videotoolbox' && end-start<10 &&
          sourceInfo.bFrames===0 && sourceInfo.fps<=30 && width<=1920 && height<=1080 ? '1' : '2';
        const overlayFilter=[subtitleClock,ass,giftFilter,giftText].filter(Boolean).join(',');
        const mux=singlePart&&!videoOnly?['-movflags','+faststart']:[];
        const audio=videoOnly?['-an']:['-map','0:a:0?',...(copyAudio?['-c:a','copy']:['-c:a','aac','-b:a','192k'])];
        const encode=(map,file,baked=false)=>{
          const rate=baked?fps:cleanFps;
          const limit=videoOnly?['-frames:v',String(frameCount(start,end,rate))]:['-t',String(end-start)];
          return [...(joined?[]:['-ss',String(Math.max(0,start-base))]),...limit,'-map',map,
            ...encoderArguments(encoder,dual&&!copyClean),'-pix_fmt','yuv420p',...(exactClean&&!baked?['-enc_time_base:v','1:60000','-fps_mode','passthrough']:['-r',String(rate)]),...audio,...mux,'-y',file];
        };
        const copied=file=>['-t',String(end-start),'-map','0:v:0','-map','0:a:0?',
          ...(job.audioStreamCopyFallback?['-c:v','copy','-c:a','aac','-b:a','192k']:['-c','copy']),...mux,'-y',file];
        let filters=[],outputs;
        if(both) {
          const bakedFilter=[overlayFilter,danmakuLabelFilter].filter(Boolean).join(',')+finish;
          const cleanFilter=[cleanTrim,labelFilter,cleanClock].filter(Boolean).join(',')||'null';
          const split=cleanTrim||labelFilter||videoOnly
            ?`split=2[plain][overlay];[plain]${cleanFilter}${finish}[clean];[overlay]${bakedFilter}[danmaku]`
            :`split=2[clean][overlay];[overlay]${bakedFilter}[danmaku]`;
          const graph=copyClean?`[0:v:0]${overlayFilter}[danmaku]`:`[0:v:0]${filter?filter+',':''}${split}`;
          filters=['-filter_complex_threads','2','-filter_complex',graph];
          outputs=[...(copyClean?copied(out):encode('[clean]',out)),...encode('[danmaku]',bakedOut,true)];
        } else if(copyClean)outputs=copied(out);
        else {
          const chain=[cleanTrim,filter,...(writeDanmaku?[overlayFilter]:[]),labelFilter,cleanClock].filter(Boolean).join(',');
          if(chain||videoOnly)filters=['-filter_threads','2','-vf',(chain||'null')+finish];
          outputs=encode('0:v:0',dual&&writeDanmaku?bakedOut:out,writeDanmaku);
        }
        const parallel=ass && encoder.hardware && !job.autoPost && source.closed===2 && singlePart && !videoOnly &&
          (bakedOnly || both) && !cleanTrim && !trimMixedClip && !job.gifts?.length && !shownLabels.length &&
          filter==='null' && sourceInfo.pixelFormat==='yuv420p';
        // When a clean encode is needed, retain the original split upstream of
        // the subtitle clock. Only the overlay branch is eligible for fan-out.
        const before=both && !copyClean ? `null,split=2[clean][overlay];[overlay]${subtitleClock}` : subtitleClock;
        const spec=parallel ? {before,ass,events:messages,from:start,to:end,width,height,fps,encoder,cpuStart:prepared.cpuStart,
          fullSource:job.scope==='full' ? sourceInfo : undefined,
          size:danmakuGeometry(height,job.danmakuStyle).size} : null;
        try{
          await renderAss(media,spec,(graph,parallelAss,assTool)=>{
            const rendered=graph && !both ? encode('[danmaku]',out,true) : outputs;
            return media.processExportVideo(['-stats_period','1','-progress','pipe:2','-nostats',...(joined||clipInput||trimMixedClip?['-copyts']:[]),'-fflags','+genpts','-threads',decodeThreads,'-f','flv','-i','pipe:0',...(graph||filters),...rendered],
            {cwd:workDir,parallelAss,assTool,input:clipInput?clipInput.open():sourceStream(media.store,source.id,start,end),stage:copyClean&&job.mode==='clean'?'copy':'render',progress:log=>{
              if(media.closed)return;
              const matches=[...log.matchAll(/(?:^|\n)out_time_us=(\d+)/g)],seconds=Number(matches.at(-1)?.[1])/1000000;
              if(!Number.isFinite(seconds)||Date.now()-lastProgress<750)return;
              lastProgress=Date.now();
              const progress=outputOffset+(start-from)+Math.max(0,Math.min(end-start,seconds));
              media.store.run('UPDATE jobs SET progress=MAX(progress,?) WHERE id=?',Math.min(.94,.01+.93*progress/totalDuration),job.id);
            }});
          });
        }catch(error){
          if(error.code==='EXPORT_OVERLAY_EXPRESSION'){
            const layers=error.filter==='drawbox'?['连麦头像']:[
              ...(filter?.includes("enable=")?['摄像头布局']:[]),
              ...(labelFilter.includes("enable=")?['连麦头像']:[]),
              ...(giftFilter?['礼物图标']:[])
            ];
            error.message=`录像 ${start.toFixed(3)}–${end.toFixed(3)} 秒，${layers.join('、')||error.filter||'画面叠加'}的时间条件无法处理。`;
          }
          throw error;
        }
        if(exactClean&&end-start<2/sourceInfo.fps)await media.probe(path.join(workDir,out));
      };
      const renderWhole=()=>renderRange({from,to,out,bakedOut,videoOnly:joined,stem:`part-${number}`});
      const renderWithAudioFallback=async()=>{
        try{await renderWhole();}catch(error){
          if(media.closed||!copyAudio||!/(?:malformed AAC bitstream|AAC bitstream[^\r\n]*(?:ADTS|extradata)|could not find tag for codec aac)/i.test(error.message))throw error;
          copyAudio=false;job.audioStreamCopyFallback=true;await renderWhole();
        }
      };
      const overlayFailure=error=>['EXPORT_OVERLAY_EXPRESSION','CAMERA_LAYOUT_COMPLEX',avatarBudgetExceeded].includes(error.code);
      const renderSplit=async()=>{
        const operation=media.exportContext?.getStore();
        if(operation)operation.splits=(operation.splits||0)+1;
        // Only the overlay failed. Keep the unmodified picture and audio on a
        // separate, verified remux path even for short/legacy split jobs.
        const independent=dual&&compatibleFull&&sourcePlan.canCopyOriginal&&!job.streamCopyFallback&&!job.audioStreamCopyFallback;
        copyClean=false;copyAudio=false;job.cleanStreamCopy=false;
        const files=[],bakedFiles=[],failedBlocks=new Set(job.overlaySplitParts?.[splitKey]||[]);
        const splitBlock=async(start,end,block,holdRadioEdges=false)=>{
          media.assertExportActive();
          // A roster change can fall between the 15 fps clean and 60 fps
          // danmaku frame boundaries. Keep any frames due on either clock.
          const cleanFrames=bakedOnly||independent?0:frameCount(start,end,cleanFps);
          const danmakuFrames=dual||bakedOnly?frameCount(start,end,fps):0;
          if(!cleanFrames&&!danmakuFrames)return;
          const stem=`part-${number}-block-${block}`,file=stem+'.mp4',baked=stem+'-danmaku.mp4';
          const cutMarker=block+'@';
          let avatarCut=[...failedBlocks].find(value=>value.startsWith(cutMarker))?.slice(cutMarker.length);
          if(!failedBlocks.has(block)&&avatarCut===undefined)try{
            const writeClean=cleanFrames>0,writeDanmaku=danmakuFrames>0;
            const outputs=[...(writeClean||bakedOnly?[file]:[]),...(dual&&writeDanmaku?[baked]:[])];
            await checkpoint.run(stem,()=>renderRange({from:start,to:end,out:file,bakedOut:baked,videoOnly:true,stem,writeClean,writeDanmaku,holdRadioEdges}),outputs);
            if(writeClean||bakedOnly)files.push({file:path.join(workDir,file),duration:bakedOnly?danmakuFrames/fps:cleanFrames/cleanFps});
            if(dual&&writeDanmaku)bakedFiles.push({file:path.join(workDir,baked),duration:danmakuFrames/fps});
            return;
          }catch(error){
            media.assertExportActive();
            if(!overlayFailure(error)||media.closed)throw error;
            if(error.code===avatarBudgetExceeded){
              const cut=error.splitAt;
              if(!(cut>start&&cut<end)||block.split('-').length>=10)throw error;
              avatarCut=String(cut);
            }else if(end-start<=2||block.split('-').length>=7)throw error;
            failedBlocks.add(avatarCut===undefined?block:cutMarker+avatarCut);
            job.overlaySplitParts[splitKey]=[...failedBlocks];media.persistExportJob(job);
          }
          const cut=avatarCut===undefined?start+Math.max(1,Math.floor((end-start)/2)):Number(avatarCut);
          await splitBlock(start,cut,block+'-0',holdRadioEdges||avatarCut!==undefined);
          await splitBlock(cut,end,block+'-1',holdRadioEdges||avatarCut!==undefined);
        };
        const length=to-from,step=length>60?60:length<2?length:Math.floor(length/2);
        for(let block=0;;block++){
          const start=from+block*step,next=start+step;
          const end=to-next<1?to:next;
          await splitBlock(start,end,String(block));
          if(end===to)break;
        }
        if(independent){
          try {
            await checkpoint.run('split-original',()=>copyOriginal(media,sourcePlan,workDir,out),[out]);
            copyClean=true;copyAudio=sourceInfo.audioStreams===1;
          } catch(error) {
            media.assertExportActive();
            if(media.closed||error.savePending||['action','temporary'].includes(mediaFailure(error)))throw error;
            job.streamCopyFallback=true;job.cleanEncodingReason=error.message;
            const plan={sources,info:sourceInfo,profile:{width,height,fps:cleanFps},recordingStyle:job.recordingStyle,
              linkmicEvents:job.linkmicEvents,cameraEvents:job.cameraEvents,sourceExport:{...sourcePlan,canCopyOriginal:false,canCopyStreams:false}};
            // Use a distinct name: split video checkpoints own part-*-block-*.
            const clean=await media.renderer.cleanVideos([{source,from,to}],plan,encoder,workDir,job,checkpoint);
            const audio=await media.renderer.audio([{source,from,to}],plan,workDir,job);
            await media.renderer.mux(clean,audio,out,workDir,'split-clean.txt');
          }
          await media.renderer.mux(bakedFiles,sourceInfo.audioStreams?out:null,bakedOut,workDir,'split-danmaku.txt');
          return;
        }
        // Encode the parent span's audio once. Per-block AAC would round and
        // introduce encoder delay at every splice.
        const audio=joined?null:await media.renderer.audio([{source,from,to}],{sources:[source],info:sourceInfo,profile:{fps:bakedOnly?fps:cleanFps},sourceExport:{canCopyStreams:false}},workDir,job);
        await media.renderer.mux(files,audio,out,workDir,`split-${number}.txt`);
        if(dual)await media.renderer.mux(bakedFiles,audio,bakedOut,workDir,`split-${number}-danmaku.txt`);
      };
      const wasSplit=Object.hasOwn(job.overlaySplitParts||{},splitKey);
      if(wasSplit){copyClean=false;copyAudio=false;}
      await checkpoint.run('part-'+number,async()=>{
        if(wasSplit)return renderSplit();
        try {
          await renderWithAudioFallback();
          if(copyClean&&entry.preserveAspect&&!sameOriginalVideo(await media.probe(path.join(workDir,out)),sourceInfo))
            throw new Error('原片画面参数校验未通过。');
        }
        catch(error) {
          media.assertExportActive();
          if(media.closed||mediaFailure(error)==='action'||mediaFailure(error)==='temporary')throw error;
          if(overlayFailure(error)) {
            if(to-from<=2&&error.code!==avatarBudgetExceeded)throw error;
            job.overlaySplitParts??={};job.overlaySplitParts[splitKey]=[];media.persistExportJob(job);
            media.store.diagnostics?.record('导出分段重试',error.message,{level:'警告'});
            return renderSplit();
          }
          if(copyClean) {
            if(!dual){error.originalCopyFailure=true;throw error;}
            copyClean=false;job.streamCopyFallback=true;job.cleanStreamCopy=false;job.cleanEncodingReason=error.message;
            try{await renderWithAudioFallback();}catch(fallback){if(encoder.hardware&&!overlayFailure(fallback)&&mediaFailure(fallback)!=='action'&&mediaFailure(fallback)!=='temporary')fallback.hardwareEncoderFailure=true;throw fallback;}
          } else {if(encoder.hardware)error.hardwareEncoderFailure=true;throw error;}
        }
      },dual?[out,bakedOut]:[out]);
      if(copyClean)job.cleanStreamCopy=true;
      if(copyAudio)job.audioStreamCopy=true;else delete job.audioStreamCopy;
      parts.push(out);
      if(joined){
        primaryFiles.push({file:path.join(workDir,out),duration:frameSpan(from,to,bakedOnly?fps:cleanFps).duration});
        if(dual)bakedFiles.push({file:path.join(workDir,bakedOut),duration:frameSpan(from,to,fps).duration});
      }
      outputOffset+=to-from;
      media.store.run('UPDATE jobs SET progress=MAX(progress,?) WHERE id=?',Math.min(.94,.01+.93*outputOffset/totalDuration),job.id);
    }
    media.store.run("UPDATE jobs SET status='finalizing',progress=.95 WHERE id=?",job.id);
    const results=await checkpoint.run('final-output',async()=>{
      let joinedAudio;
      if(joined){
        joinedAudio=await media.renderer.audio(segments,{sources:[first],info,profile:{fps:bakedOnly?normalizedDanmakuStyle(job.danmakuStyle).fps:cleanFps},sourceExport:sourcePlan},workDir,job,checkpoint);
        if(connectedDual){
          await media.renderer.mux([{file:path.join(workDir,'connected-clean-video.mp4'),duration:connected.duration}],joinedAudio,'final.mp4',workDir,'clean-concat.txt');
        }
        await media.renderer.mux(primaryFiles,joinedAudio,connectedDual?'final-danmaku.mp4':'final.mp4',workDir,'concat.txt');
      }else if(!singlePart) {
        await concatParts(media,workDir,parts,false);
      }
      const results=[{temporary:'final.mp4',file:output}];
      if(dual){
        if(joined)await media.renderer.mux(bakedFiles,joinedAudio,'final-danmaku.mp4',workDir,'concat-danmaku.txt');
        else if(!singlePart) {
          await concatParts(media,workDir,parts,true);
        }
      }
      if(dual || connectedDual) results.push({temporary:'final-danmaku.mp4',file:clipFile(output,'danmaku')});
      return results;
    },value=>value.map(item=>item.temporary));
    // A resumed job may reserve a new destination without changing its media.
    for(const result of results)result.file=result.temporary==='final-danmaku.mp4'?clipFile(output,'danmaku'):output;
    if(job.mode==='dual')job.output.danmakuFile=results[1].file;
    return await media.publishFiles(job,workDir,results);
  } finally {
    await checkpoint.finish();
  }
}
