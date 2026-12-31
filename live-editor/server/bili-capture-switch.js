import { initialInput, probeBackup } from './bili-capture-input.js';

// A connection that is merely slow must be allowed to deliver its backlog.
// Start observing alternatives at 4 s. Keep the 8 s watchdog and 2.3 s grace
// for a primary whose alternatives have not returned usable media.
const defaults = {warmMs:4000,switchMs:8000,graceMs:2300,tickMs:200};

async function follow(input, destination, {api,id,routes,signal,confirm,report,limits}) {
  let backup, writing = false, forced = false, audio = false;
  let videoAt = performance.now(), audioAt = videoAt, epoch, lastVideo, lastAudio;
  const warm = () => backup ??= probeBackup(api,id,routes,input.route,signal,audio,limits);
  const timer = setInterval(()=>{
    if (signal.aborted || forced || writing) return;
    const idle = performance.now() - (audio ? Math.min(videoAt,audioAt) : videoAt);
    if (idle >= limits.warmMs) warm();
    if (idle >= limits.switchMs && (backup?.ready || idle >= limits.switchMs + limits.graceMs)) {
      forced = true;
      input.controller.abort();
    }
  },limits.tickMs);
  try {
    let frames = input.frames;
    input.frames = [];
    while (frames && !signal.aborted) {
      if (frames.length) {
        writing = true;
        await destination.write(frames);
        writing = false;
        const now = performance.now();
        for (const frame of frames) {
          if (frame.epoch !== epoch) {
            epoch = frame.epoch;
            lastAudio = lastVideo = -Infinity;
            audio = !!epoch.audio;
            audioAt = videoAt = now;
          }
          if (frame.tag[0] === 9 && frame.time > lastVideo) { lastVideo = frame.time; videoAt = now; }
          if (frame.tag[0] === 8 && frame.time > lastAudio) { lastAudio = frame.time; audioAt = now; }
        }
        if (backup && now-videoAt < limits.warmMs && (!audio || now-audioAt < limits.warmMs)) {
          const unused = backup;
          backup = null;
          await unused.close();
          report('主线路已恢复，继续写入原文件。');
        }
      }
      try { frames = await input.read(); }
      catch { break; } // Only transport/format failures can switch a route.
    }
    clearInterval(timer);
    if (signal.aborted) return null;
    report(forced ? '有效媒体停滞，检查同画质备线。' : '直播线路中断，核对场次与可用备线。');
    if (!await confirm(signal)) return null;
    const next = await warm().take();
    if (!next) return null;
    if (signal.aborted) { await next.close(); return null; }
    return next;
  } finally {
    clearInterval(timer);
    await backup?.close();
    await input.close();
  }
}

// The caller owns the session and the disk stop latch. A new transport is
// never allowed to reuse the previous file without an exact overlap check.
export async function captureBroadcast({api,id,routes,signal,destination,confirm,report=()=>{},timing}) {
  const context = {api,id,routes,signal,confirm,report,limits:{...defaults,...timing}};
  let input = await initialInput(api,id,routes,signal);
  if (signal.aborted) { await input.close(); return; }
  while (input) {
    input = await follow(input,destination,context);
  }
}
