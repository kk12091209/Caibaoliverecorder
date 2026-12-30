import path from 'node:path';
import { preparedVideoClock } from './export-encoding.js';
import { hashRender } from './render-layout.js';

function incompatible() {
  return Object.assign(new Error('分片编码参数不一致，无法安全拼接。'), {code:'PREP_INCOMPATIBLE'});
}

// Probe the whole set before picking a reference. The first block may be the
// single stale cache hit among hundreds of already finished foreground blocks.
export async function compatibleForegroundFiles(pipeline, plan, parts, workDir, checkpoint, overlap) {
  const {media} = pipeline, {fps, reorderFrames} = plan.profile;
  const valid = (info, part) => !!info.encodingSignature && (!reorderFrames ||
    info.audioStreams === 0 && preparedVideoClock(info, Math.round(part.duration*fps), fps, reorderFrames));
  const active = () => {
    media.assertExportActive?.();
    if (media.closed) throw new Error('视频服务已关闭。');
  };
  // Snapshot hits before a probe can evict the next file from the bounded map.
  const infos = reorderFrames ? parts.map(p => pipeline.encodedInfo.get(p.file)) : [];
  const groups = new Map();
  for (const [i,part] of parts.entries()) {
    active();
    const info = infos[i] ??= await pipeline.inspect(part.file);
    if (!valid(info, part)) continue;
    const group = groups.get(info.encodingSignature) ?? {seconds:0, foreground:0};
    group.seconds += part.duration;
    if (!part.cached && !part.reusedSlice && !part.patch) group.foreground += part.duration;
    groups.set(info.encodingSignature, group);
  }
  const [target] = [...groups].sort((a,b) => b[1].seconds-a[1].seconds || b[1].foreground-a[1].foreground)[0] ?? [];
  if (!target) throw incompatible();
  const matches = (info, part) => valid(info, part) && info.encodingSignature === target;
  const files = [];
  for (const [i,part] of parts.entries()) {
    let info = infos[i];
    if (!matches(info, part)) {
      active();
      // A streaming mux may already have consumed the old prefix. Its owner
      // will abort it and close all read handles before the regular fallback.
      if (overlap?.prefix) throw incompatible();
      // Never rewrite a shared lease, a slice, or a multi-file checkpoint.
      // A separate receipt is useful if recording interrupts this repair.
      const name = `part-${i}-block-0${plan.cleanVideo?'-danmaku':''}.mp4`;
      const file = path.join(workDir,name);
      const key = hashRender(['compat-v1',part.source.id,part.from,part.to,part.readTo,name,target]);
      const render = async () => {
        active();
        pipeline.encodedInfo.delete(file);
        await pipeline.renderVideo(plan,part.source,part.from,part.to,file,{
          signal:media.exportSignal?.(),readTo:part.readTo
        });
        if (!matches(await pipeline.inspect(file),part)) throw incompatible();
      };
      pipeline.encodedInfo.delete(file);
      if (checkpoint) await checkpoint.run(key,render,[name]);
      else await render();
      active();
      info = await pipeline.inspect(file);
      if (!matches(info,part)) throw incompatible();
      part.file = file;
      delete part.patch;
      delete part.assisted;
      part.cached = part.reusedSlice = false;
      const op = media.exportContext?.getStore();
      if (op) op.compatibilityRepairs = (op.compatibilityRepairs || 0) + 1;
    }
    // Tiny standalone CPU files can omit the usual negative decode timestamp.
    const tiny = plan.cpuCheckpoints && info.bFrames>0 && info.frames<=info.bFrames;
    files.push({file:part.file,duration:part.duration,...(reorderFrames?{verified:info}:{}),
      ...(tiny?{shortClock:{fps,lead:info.bFrames}}:{})});
  }
  return files;
}
