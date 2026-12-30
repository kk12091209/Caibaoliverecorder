import {createHash} from 'node:crypto';
import {readTrackScan} from './recording-track-scan.js';
import {codecHeaderSignature} from './source-range-identity.js';
import {fullCopyIssue} from './export-encoding.js';
import {hasLinkmicOverlay} from '../shared/linkmic-labels.js';
import {cameraLayout} from '../shared/recording-style.js';

// The demuxer's AVC configuration must actually belong to this sealed source.
// A missing aspect declaration may be preserved, never manufactured or
// substituted for an explicit non-square pixel aspect.
export function avcHash(info) {
  try {
    const fields=JSON.parse(info.encodingSignature);
    if(fields.length===9&&fields[0]==='h264'&&/^SHA256:[a-f0-9]{64}$/i.test(fields[8]))return fields[8].toLowerCase();
  }catch{ /* Historical metadata has no decoder configuration. */ }
}

function matchesHeader(info,encoded) {
  const avc=avcHash(info);
  if(!avc||!encoded)return false;
  const tag=Buffer.from(encoded,'base64');
  return tag.length>26&&tag[0]===9&&(tag[11]&15)===7&&tag[12]===0&&tag[16]===1&&
    'sha256:'+createHash('sha256').update(tag.subarray(16,-4)).digest('hex')===avc;
}

export function sameOriginalVideo(info,raw) {
  return info.codec===raw.codec&&info.videoStreams===1&&info.width===raw.width&&info.height===raw.height&&
    info.pixelFormat===raw.pixelFormat&&info.sampleAspectRatio===raw.sampleAspectRatio&&
    info.fps===raw.fps&&!!avcHash(raw)&&avcHash(info)===avcHash(raw);
}

// Only consider an isolated excursion with a known keyframe both on entry
// and on return. Bound the index work. Unclassified transitions stay on the
// complete decode path, even when a later header happens to look familiar.
function changedInterval(store,entry){
  const {source,info}=entry;
  const blocks=store.all('SELECT header,MIN(seq) lo,MAX(seq) hi FROM chunk_identities WHERE source=? GROUP BY header LIMIT 33',source.id);
  if(blocks.length>32)return;
  const changed=blocks.filter(b=>!matchesHeader(info,JSON.parse(b.header).video));
  if(!changed.length)return;
  const from=Math.min(...changed.map(b=>b.lo)),to=Math.max(...changed.map(b=>b.hi))+1;
  if(!from||to-from>200)return;
  const key=seq=>store.get('SELECT time FROM keyframes WHERE source=? AND seq=? ORDER BY time LIMIT 1',source.id,seq)?.time;
  const time=key(from),end=key(to);
  if(!Number.isFinite(time)||!(end>time)||end-time>180)return;
  return {source:source.id,time,end};
}

// One shared range decision, two independent decoder histories. A change to
// one header never authorizes changing the other track or skipping clock checks.
export function trackDecisions(store,job,entries,{keepUnspecifiedAspect=false}={}){
  const rangeIssue=job.scope!=='full'||job.ranges.length!==1?'精确剪辑沿用逐帧处理。':!entries.length?'没有完整来源。':'';
  let videoIssue=rangeIssue,audioIssue=rangeIssue,reference,aac,previousAudioStreams;
  const mixed='来源的编码参数或编码头不一致，沿用完整编码。';
  const silent=entries.every(e=>e.info.audioStreams===0);
  for(const entry of entries){
    const {source,from,to,info,wholeFromSource,base}=entry;
    const range={start:from,end:entry.seamEnd?source.start+source.duration:to};
    const input={scope:'full',ranges:[range]},key=wholeFromSource?source.start:base;
    const whole=!rangeIssue&&source.closed===2&&Math.abs(from-source.start)<.001&&
      Math.abs(range.end-source.start-source.duration)<.001&&Math.abs(key-from)<.001;
    const rows=whole?store.all('SELECT DISTINCT header FROM chunk_identities WHERE source=?',source.id):[];
    const videos=new Set(),audio=new Set();
    for(const row of rows){
      const value=JSON.parse(codecHeaderSignature(row.header));
      videos.add(value.video);audio.add(value.audio);
    }
    const header=videos.values().next().value,config=audio.values().next().value;
    const scan=whole?readTrackScan(store,source):null;
    entry.checkedAudio=!!(scan?.continuous&&scan.audio>0&&scan.rate>0&&audio.size===1&&config&&
      Math.abs(scan.audioEnd/1000-source.duration)<=1024/scan.rate+.002);
    if(scan?.changes)entry.changes=scan.changes;
    const stable=videos.size===1&&matchesHeader(info,header);
    const preserve=info.sampleAspectRatio==null&&stable&&entries.length===1;
    entry.preserveAspect=preserve;
    const video=fullCopyIssue(input,[source],info,key,{keepUnspecifiedAspect:keepUnspecifiedAspect||preserve,videoOnly:true});
    const current=JSON.stringify([info.encodingSignature,info.fps,header]);
    const requireHistory=entries.length>1||wholeFromSource;
    if(!video&&videos.size===2&&!videos.has(undefined)&&entries.length===1&&job.mode!=='danmaku'&&info.bFrames===0)
      entry.changed=changedInterval(store,entry);
    entry.videoIssue=video||(videos.size>1||requireHistory&&(!header||!info.encodingSignature)?mixed:'');
    entry.audioIssue=!whole?'音频范围或起点需要精确处理':
      !silent&&(info.audioStreams!==1||info.audioCodec!=='aac')?'音轨数量或编码不支持直封':
      audio.size>1||requireHistory&&!silent&&!config?'音频编码头不一致':'';
    videoIssue ||= entry.videoIssue||(reference&&reference!==current?mixed:'');
    audioIssue ||= entry.audioIssue||(previousAudioStreams!==undefined&&(previousAudioStreams!==info.audioStreams||aac!==config)?'各段音轨配置不同':'');
    reference=current;aac=config;previousAudioStreams=info.audioStreams;
    entry.issue=entry.videoIssue||entry.audioIssue;
    entry.whole=!entry.issue;
  }
  const canCopyStreams=!videoIssue&&!audioIssue;
  if((job.linkmicEvents||[]).some(hasLinkmicOverlay))videoIssue||='需要把连麦标注绘入画面。';
  if(job.recordingStyle&&job.recordingStyle.cameraPosition!=='original'&&(job.cameraEvents||[]).some(e=>
    cameraLayout(e.layout)&&entries.some(s=>s.source.id===e.source&&s.from<e.end&&s.to>e.time)))
    videoIssue||='需要按录制样式调整独立摄像头。';
  // A separate soundtrack follows the normalized output clock. For multiple
  // FLVs keep video only on simple, independently decodable, aligned joins.
  const separatePicture=!videoIssue&&entries.length<=16&&entries.every(e=>!e.seamEnd&&
    (entries.length===1||!e.wholeFromSource&&e.info.bFrames===0&&e.info.sampleAspectRatio==='1:1'));
  return {separatePicture,canCopyStreams,canCopyAudio:!audioIssue&&!silent,canCopyVideo:!videoIssue,
    canCopyOriginal:!videoIssue&&!audioIssue,reason:videoIssue||audioIssue,videoIssue,audioIssue,silent};
}
