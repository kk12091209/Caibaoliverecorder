import { readSeamOverlay } from './overlay-seams.js';
import { giftHistoryStart, giftMessages } from './gifts.js';
import { freezeGiftArt, savedAppearance } from './gift-appearance.js';
import { GIFT_LAYOUT_VERSION, savedGiftStyle } from '../shared/gifts.js';
import { giftTimeline, giftTimelineSteps, giftRange } from '../shared/gift-layout.js';
import { giftIconKey } from './gift-icons.js';
import { hashRender, assertRenderActive } from './render-layout.js';
import { setImmediate as yieldTurn } from 'node:timers/promises';

// Preview toggles do not change any exported pixel.
export function giftSettingsKey(style,appearance){
  if(!style.export&&!style.scExport)return null;
  const {preview,scPreview,...settings}=style;
  return hashRender([GIFT_LAYOUT_VERSION,settings,appearance]);
}

// Only the enqueue path may fetch missing artwork. Background rendering and
// cache validation take a local snapshot and can be invalidated per interval.
export async function snapshotGifts(store,job,sources,segments,giftStyle,appearance,{cachedOnly=false}={}) {
  const {export:giftsEnabled,scExport:superChatEnabled}=giftStyle, id=job.session;
  if(!giftsEnabled&&!superChatEnabled)return;
  job.giftStyle={...giftStyle};
  job.giftSettingsKey=giftSettingsKey(giftStyle,appearance);
  job.giftLayoutVersion=GIFT_LAYOUT_VERSION;
  const from=giftHistoryStart(store,id,Math.min(job.ranges[0].start,...segments.map(s=>s.from)));
  const to=Math.max(job.ranges.at(-1).end,...segments.map(s=>s.to));
  const excluded=new Set(job.excluded);
  job.gifts=readSeamOverlay(sources,from,to,(start,end)=>giftMessages(store,id,{from:start,to:end,maxUpdateTime:to,limit:-1,style:giftStyle,overlay:true,
    includeGifts:giftsEnabled,includeSuperChat:superChatEnabled})).filter(g=>!excluded.has(g.id));
  // Keep the submitted text style and render checkpoints for older jobs.
  if(job.gifts.some(gift=>gift.type==='sc'))job.giftStyle.outlineSuperChats=true;
  job.giftCameras=(store.linkmic?.cameraEvents?.(id,from,to)||[]).filter(event=>event.time<to&&event.end>from);
  const artwork=job.gifts.filter(g=>g.type!=='sc'&&g.time<to).sort((a,b)=>Number(a.time<job.ranges[0].start)-Number(b.time<job.ranges[0].start));
  await freezeGiftArt(store,job,artwork,appearance,{cachedOnly});
}

export function giftTrack(job,sources,width,height,layout=giftTimeline) {
  if(!job.gifts?.length||job.giftLayoutVersion!==GIFT_LAYOUT_VERSION)return null;
  return layout(job.gifts,width,height,job.giftStyle,{cameraEvents:job.giftCameras,recordingStyle:job.recordingStyle,
    cameraSizeAt:event=>sources.find(source=>source.id===event.source)?.metadata,
    outlineSuperChats:job.giftStyle.outlineSuperChats===true});
}

export async function renderGifts(store,snapshot,session,sources,recordingStyle,width,height,{signal,previous}={}) {
  let job=snapshot;
  if(!Object.hasOwn(snapshot,'mode')){
    const style=savedGiftStyle(store);
    if(!style.export&&!style.scExport)return null;
    job={session:session.id,recordingStyle,excluded:snapshot.excluded||[],ranges:[{start:0,end:session.duration}]};
    await snapshotGifts(store,job,sources,[],style,savedAppearance(store),{cachedOnly:true});
  }
  if(!job.gifts?.length||job.giftLayoutVersion!==GIFT_LAYOUT_VERSION)return null;
  assertRenderActive(signal);
  const {giftIcons:icons={},giftStyle:style}=job;
  const digests=new Map(Object.entries(icons).map(([key,data])=>[key,hashRender(data)]));
  // The aggregate invalidates an in-memory inventory only. Cache lookup below
  // depends on pixels visible in a specific block, not on later combo updates.
  const stamp=hashRender([width,height,job.gifts,job.giftCameras,job.recordingStyle,style,[...digests],
    sources.map(s=>[s.id,s.metadata?.width,s.metadata?.height])]);
  if(previous?.stamp===stamp)return previous;
  const iter=giftTrack(job,sources,width,height,giftTimelineSteps);
  for(;;){
    const result=iter.next();
    if(result.done)return result.value.length?{track:result.value,icons,style,digests,stamp}:null;
    await yieldTurn();
    assertRenderActive(signal);
  }
}

export function giftBlockSignature(gifts,from,to) {
  if(!gifts)return null;
  const visible=giftRange(gifts.track,from,to);
  if(!visible.length)return null;
  const {style,digests}=gifts;
  const slices=visible.map(s=>[s.start,s.end,s.items.map(({entry,...item})=>{
    const sc=entry.type==='sc',choice=sc&&style.tiers?.[item.tier];
    const key=sc?choice?.background||style.backgroundKey:entry.artworkKey||(entry.icon&&giftIconKey(entry.icon));
    return [item,entry.type,!!entry.noArtwork,sc?choice:null,sc&&!choice?.background?style.backgroundFrame:null,
      key||null,digests.get(key)||null];
  })]);
  return hashRender(['gift-pixels-v2',style.textScale,style.appearanceVersion,slices]);
}
