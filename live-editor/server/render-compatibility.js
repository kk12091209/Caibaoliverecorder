import path from 'node:path';
import { preparedVideoClock } from './export-encoding.js';
import { hashRender } from './render-layout.js';
import { mediaFailure } from './media-retry.js';
import { remuxOptions, remuxVerified, repairPlan, signatureDifferences, signatureGroup } from './render-remux.js';

function incompatible() {
  return Object.assign(new Error('分片编码参数不一致，无法安全拼接。'), {code:'PREP_INCOMPATIBLE'});
}

function conflict(op,part,index,info,target){
  if(!op)return;
  const details=op.conflicts??={count:0,seconds:0,samples:[]};
  details.count++;
  details.seconds+=part.duration;
  if(details.samples.length<3)details.samples.push({
    block:index+1,from:part.from,to:part.to,origin:part.cached?'缓存':part.reusedSlice?'裁剪':part.patch?'修补':'导出',
    fields:signatureDifferences(info,target)
  });
}

// Probe the whole set before picking a reference. The first block may be the
// single stale cache hit among hundreds of already finished foreground blocks.
export async function compatibleForegroundFiles(pipeline, plan, parts, workDir, checkpoint, overlap) {
  const {media} = pipeline, {fps, reorderFrames} = plan.profile;
  const op=media.exportContext?.getStore();
  if(op)op.renderPhase=plan.cleanVideo?'纯净版分片检查':'弹幕分片检查';
  const valid = (info, part) => {
    if(!info?.encodingSignature)return false;
    const frames=Math.round(part.duration*fps);
    if(reorderFrames)return info.audioStreams===0&&preparedVideoClock(info,frames,fps,reorderFrames);
    // CPU checkpoints have their own fractional-rate and short GOP rules.
    // Prepared MP4s use a fixed frame grid, including restored hardware blocks.
    if(!plan.cpuCheckpoints&&info.metadataVersion===2&&[30,60].includes(fps))
      return info.audioStreams===0&&preparedVideoClock(info,frames,fps,0);
    return true;
  };
  const active = () => {
    media.assertExportActive?.();
    if (media.closed) throw new Error('视频服务已关闭。');
  };
  // Snapshot hits before a probe can evict the next file from the bounded map.
  const infos = reorderFrames ? parts.map(p => pipeline.encodedInfo.get(p.file)) : [];
  const groups = new Map();
  for (const [i,part] of parts.entries()) {
    active();
    if(!infos[i])try{infos[i]=await pipeline.inspect(part.file);}
    catch(error){
      active();
      if(error.code!=='INVALID_VIDEO_PART'||error.savePending||error.automaticYield||
         error.name==='AbortError'||mediaFailure(error)!=='stop')throw error;
    }
    const info = infos[i];
    if (!valid(info, part)) continue;
    const signature=info.encodingSignature;
    const key=!plan.cpuCheckpoints&&[30,60].includes(fps)?signatureGroup(signature):signature;
    const group=groups.get(key)??{seconds:0,foreground:0,target:signature};
    if(signature===key)group.target=signature;
    group.seconds += part.duration;
    if (!part.cached && !part.reusedSlice && !part.patch) group.foreground += part.duration;
    groups.set(key,group);
  }
  const target=[...groups.values()].sort((a,b)=>b.seconds-a.seconds||b.foreground-a.foreground)[0]?.target;
  const matches = (info, part) => valid(info, part) && info.encodingSignature === target;
  // Account for all affected intervals even if the first repair fails.
  const bad=[];
  for(const [i,part] of parts.entries())if(!matches(infos[i],part)){
    bad.push(i);
    conflict(op,part,i,infos[i],target);
  }
  if(!target)throw incompatible();
  if(bad.length&&overlap?.prefix){
    await overlap.discardPrefix();
    active();
    if(op)op.prefixRestarted=true;
  }
  if(op&&bad.length)op.renderPhase=plan.cleanVideo?'纯净版分片修复':'弹幕分片修复';
  for(const i of bad){
    active();
    const part=parts[i];
    // A private file and receipt keep leases and original multi-block
    // checkpoints intact, even if we are interrupted after a successful repair.
    const name=`part-${i}-block-0${plan.cleanVideo?'-danmaku':''}.mp4`;
    const file=path.join(workDir,name);
    const options=remuxOptions(infos[i],target,part,plan.profile);
    const key=hashRender(['compat-v1',part.source.id,part.from,part.to,part.readTo,name,target]);
    const repair=async()=>{
      active();
      pipeline.encodedInfo.delete(file);
      if(options&&await remuxVerified(pipeline,part,file,target,plan.profile,options))return {copied:true};
      active();
      pipeline.encodedInfo.delete(file);
      await pipeline.renderVideo(repairPlan(plan,infos[i],target),part.source,part.from,part.to,file,{
        signal:media.exportSignal?.(),readTo:part.readTo
      });
      if(!matches(await pipeline.inspect(file),part))throw incompatible();
      return {copied:false};
    };
    pipeline.encodedInfo.delete(file);
    const result=checkpoint?await checkpoint.run(key,repair,[name]):await repair();
    active();
    infos[i]=await pipeline.inspect(file);
    if(!matches(infos[i],part))throw incompatible();
    part.file=file;
    if(result?.copied){
      if(op){
        op.remuxedBlocks=(op.remuxedBlocks||0)+1;
        op.remuxedSeconds=(op.remuxedSeconds||0)+part.duration;
      }
    }else{
      delete part.patch;
      delete part.assisted;
      part.cached=part.reusedSlice=false;
      if(op){
        op.compatibilityRepairs=(op.compatibilityRepairs||0)+1;
        op.repairSeconds=(op.repairSeconds||0)+part.duration;
      }
    }
  }
  // Even zero-B-frame hardware exports must prove the completed track after
  // a repair. Leave the healthy fast path and CPU checkpoint rules unchanged.
  const verify=reorderFrames||bad.length&&!plan.cpuCheckpoints&&[30,60].includes(fps);
  return parts.map((part,i)=>{
    const info=infos[i];
    // Tiny standalone CPU files can omit the usual negative decode timestamp.
    const tiny=plan.cpuCheckpoints&&info.bFrames>0&&info.frames<=info.bFrames;
    return {file:part.file,duration:part.duration,...(verify?{verified:info}:{}),
      ...(tiny?{shortClock:{fps,lead:info.bFrames}}:{})};
  });
}
