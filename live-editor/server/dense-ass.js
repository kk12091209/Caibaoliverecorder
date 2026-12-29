import { mediaFailure } from './media-retry.js';
import { cpuTotals } from './live-system-resources.js';
import { setTimeout as delay } from 'node:timers/promises';
import { lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const GiB = 1024 ** 3;
const incompatible = new WeakSet();
const unavailable = new WeakSet();
const upstream = fileURLToPath(new URL('../../.tools/runtime/ffmpeg/ffmpeg', import.meta.url));
const combinedRenderer = fileURLToPath(new URL('../../.tools/ass-9.0.2-v3/ffmpeg', import.meta.url));
const localRenderer = fileURLToPath(new URL('../../.tools/ass-9.0.2-v2/ffmpeg', import.meta.url));
const legacyRenderer = fileURLToPath(new URL('../../.tools/ass-9.0.2-v1/ffmpeg', import.meta.url));
const bundled = fileURLToPath(new URL('../../runtime/ffmpeg/ffmpeg', import.meta.url));
const bundledRenderer = fileURLToPath(new URL('../../runtime/ffmpeg/ass/ffmpeg', import.meta.url));

function busy(media) {
  return media.closed || media.isRecording?.() || media.previews?.size || media.interactiveChildren?.size ||
    media.scheduler?.queue?.some(item=>item.kind==='interactive') ||
    [...(media.scheduler?.active || [])].some(item=>item.kind==='interactive');
}

function batchCapacity(media) {
  const batches=[...(media.foregroundBatches || []), ...(media.backgroundBatches || [])];
  return batches.length>1 ? 0 : batches[0]?.capacity ?? 1;
}

// Recheck at the head of the scheduler, before spawning an encoder or
// pulling input. The queue may have been blocked by unrelated work.
const retrySerial=Symbol('recheck dense export');
function admission(media, workers) {
  const validUntil=performance.now()+1500;
  let nextCheck=0;
  return {
    checkStart() {
      if (performance.now()>=validUntil || busy(media) || incompatible.has(media) ||
          batchCapacity(media)!==workers) throw retrySerial;
    },
    shouldYield() {
      const now=performance.now();
      if (now<nextCheck) return false;
      nextCheck=now+500;
      return Boolean(busy(media));
    }
  };
}

const cpuIntervalMs=60;
// Only keep the first counter, never a decision to run in parallel. Metadata
// probing and layout can cover the sample interval without a polling timer.
export function beginAssSample() {
  try { return {counts:cpuTotals(),at:performance.now()}; }
  catch { return undefined; }
}

async function idleCores(sample,first) {
  let usage=sample.cpuUsage;
  if (usage===undefined) {
    const age=first?performance.now()-first.at:Infinity;
    // Discard the initial counter after a slow probe or scheduler wait.
    const fresh=age>=0 && age<=cpuIntervalMs*3;
    const start=fresh?first.counts:cpuTotals();
    const remaining=fresh?Math.ceil(cpuIntervalMs-age):cpuIntervalMs;
    if (remaining>0) await delay(remaining);
    const end=cpuTotals(), elapsed=end.total-start.total;
    if (elapsed<=0) return 0;
    usage=1-(end.idle-start.idle)/elapsed;
  }
  return Number.isFinite(usage) && usage>=0 && usage<=1 ? (1-usage)*sample.cores : 0;
}

function overlayDensity({encoder, events, from, to, width, height, fps, size}) {
  if (!encoder?.hardware || encoder.id !== 'h264_videotoolbox' ||
      width !== 1920 || height !== 1080 || fps !== 60 || !(size >= 28 && size <= 40) ||
      !(to-from >= 10) || events.length < (to-from)*12) return 0;
  // Estimate simultaneous visible characters. A few very long lines, or a
  // short burst at the very end of a block, should not trigger parallel work.
  let glyphSeconds = 0;
  for (const event of events) {
    const seconds = Math.max(0, Math.min(to, event.end) - Math.max(from, event.time + (event.entryDelay || 0)));
    glyphSeconds += seconds * Math.min(30, event.text.length);
  }
  return glyphSeconds / (to-from);
}

// Each helper belongs to exactly one stock runtime. Never derive an
// executable from a user-supplied FFmpeg path or a recording directory.
function assTool(media, source,withIcons=false) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' ||
      unavailable.has(media) ||
      source?.codec !== 'h264' || source.pixelFormat !== 'yuv420p' || source.videoStreams !== 1 ||
      !(source.audioStreams === 0 || (source.audioStreams === 1 && source.audioCodec === 'aac'))) return;
  const tools=media.ffmpeg===bundled?[bundledRenderer]:
    media.ffmpeg===upstream?(withIcons?[combinedRenderer,localRenderer]:[combinedRenderer,localRenderer,legacyRenderer]):[];
  for(const renderer of tools)try {
    const tool=lstatSync(renderer,{throwIfNoEntry:false});
    if (tool?.isFile() && (tool.mode & 0o100) &&
        (renderer===bundledRenderer || tool.mtimeMs>=lstatSync(upstream).mtimeMs)) return renderer;
  } catch { /* The stock renderer remains available. */ }
}

// Older development tools do not contain the matching software encoder.
// Bundles own both their script version and signed runtime.
export function cooperativeRenderer(media,source) {
  const tool=assTool(media,source,true);
  if(tool===combinedRenderer||tool===bundledRenderer)return tool;
}

// Reducing the cost of a single subtitle pass does not grant another
// worker. Recordings and previews retain their existing admission limits.
async function lanesFor(media, {cpuStart}, workers, density) {
  if (!(density >= 1200) || incompatible.has(media) || busy(media) ||
      ![1,2].includes(workers) || ['single','legacy'].includes(media.idlePolicy?.mode) ||
      media.preparationContext?.getStore()?.automatic) return 1;
  try {
    const sample = await media.idlePolicy?.resources?.({maxAgeMs:5000});
    if (!sample || ![sample.cores,sample.total,sample.available].every(Number.isFinite) ||
        sample.cores<8 || sample.total<8*GiB || sample.available<(3+workers)*GiB || busy(media)) return 1;
    const idle=await idleCores(sample,cpuStart);
    // Leave two cores for decoding, the workbench and the rest of the system.
    if (idle<2*workers+2 || busy(media) || workers!==batchCapacity(media)) return 1;
    return workers===1 && sample.cores>=10 && sample.total>=16*GiB && sample.available>=6*GiB &&
      idle>=5 && density>=2000 ? 3 : 2;
  } catch { return 1; }
}

// Partition complete *frames* after the existing fps conversion. Each branch
// sees identical PTS, glyphs and stacking order. A single encoder still owns
// the entire GOP and the audio path never passes through these filters.
export function parallelAssGraph(lanes, before, ass, after, fps) {
  const inputs = Array.from({length:lanes}, (_, i) => '[chatIn' + i + ']');
  const outputs = inputs.map((_, i) => '[chatOut' + i + ']');
  // interleave needs a lookahead on each branch at EOF. Mark the real frames,
  // feed one unmarked drain frame per branch, and discard all drain frames
  // before any trim or encoding. Never guess the source length or clone a tail.
  const key = 'lavfi.caibo.chat.frame';
  const split = [before, 'metadata=mode=add:key=' + key + ':value=1', 'tpad=stop_mode=add:stop=' + lanes,
    "select=n=" + lanes + ":e='mod(n," + lanes + ")+1'" + inputs.join('')].join(',');
  const merge = ['interleave=' + lanes + ':duration=longest', 'settb=1/' + fps,
    'metadata=mode=select:key=' + key + ':value=1', 'metadata=mode=delete:key=' + key, after].filter(Boolean).join(',');
  return ['-filter_complex_threads', '1', '-filter_complex', '[0:v:0]' + split,
    ...inputs.flatMap((name, i) => ['-filter_complex', name + ass + outputs[i]]),
    '-filter_complex', outputs.join('') + merge + '[danmaku]'];
}

// run must open a fresh stream for each attempt. Unsupported external FFmpeg
// builds fall back once. Never retry cancellation, storage or source failures.
export async function renderAss(media, spec, render) {
  if (!spec) return render();
  const workers=batchCapacity(media);
  // The optional image-capable helper accelerates the existing mask loop
  // inside one renderer. Do not duplicate the artwork graph across workers.
  const icons=spec.giftLayer===true&&spec.encoder?.hardware&&spec.encoder.id==='h264_videotoolbox'&&
    [30,60].includes(spec.fps)&&spec.width*spec.height>=640*360;
  const density=spec.giftLayer?0:overlayDensity(spec);
  const lanes=await lanesFor(media,spec,workers,density);
  const tool=(icons||density>=1200)&&assTool(media,spec.fullSource,!!icons);
  const run=!tool ? render : async (graph,permit)=>{
    if (unavailable.has(media)) return render(graph,permit);
    try { return await render(graph,permit,tool); }
    catch (error) {
      const cannotStart=error?.path===tool && ['ENOENT','EACCES','ENOEXEC','EPERM'].includes(error.code);
      if (media.closed || spec.signal?.aborted || error?.name==='AbortError' ||
          !(cannotStart || (error?.assToolFailure && mediaFailure(error)==='stop'))) throw error;
      media.assertExportActive?.();
      unavailable.add(media);
      return render(graph,permit);
    }
  };
  if (lanes === 1) return run();
  try {
    return await run(parallelAssGraph(lanes, spec.before, spec.ass, spec.after, spec.fps),
      admission(media,workers));
  } catch (error) {
    if (error===retrySerial) {
      media.assertExportActive?.();
      if (media.closed || spec.signal?.aborted) throw Object.assign(new Error('媒体处理已取消。'),{name:'AbortError'});
      return run();
    }
    if (media.closed || spec.signal?.aborted || mediaFailure(error) !== 'stop' ||
        error.name === 'AbortError' || error.code === 'EXPORT_CANCELLED' ||
        !/No such filter|Error (?:opening|initializing|binding|parsing|reinitializing) filter|Invalid stream specifier|matches no streams|Cannot find a matching stream|Filter graph|not connected/i.test(error.message)) throw error;
    media.assertExportActive?.();
    incompatible.add(media);
    return run();
  }
}
