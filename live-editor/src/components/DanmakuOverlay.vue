<script setup>
import { computed, ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { layoutDanmaku, commentX, DanmakuTimeline } from '../danmaku-layout.js';
import { DanmakuClock, DanmakuCache } from '../danmaku-clock.js';
import { danmakuGeometry, danmakuDuration, normalizedDanmakuStyle } from '../../shared/danmaku-style.js';
import { containedVideoFrame } from '../../shared/video-geometry.js';
import {applyMessageEdit} from '../../shared/message-edits.js';
import { normalizedHighlightStyle } from '../../shared/highlight-style.js';

const props = defineProps({ video: Object, base: { type: Number, default: 0 }, messages: { type: Array, default: () => [] }, excluded: Object,highlighted:Object,highlightStyle:Object,messageEdits:Object, enabled: Boolean, loading: Boolean, font: Object, style: Object });
const emit = defineEmits(['visible-danmaku']);
const canvas = ref(null);
const highlightGlow = computed(() => {
  const {color,scale} = normalizedHighlightStyle(props.highlightStyle);
  return color ?? (scale === 1 ? '#ffd2aa' : '');
});
const defaultFamilies = '"Microsoft YaHei", "Segoe UI", sans-serif';
let fontStyle = '500', fontFamilies = defaultFamilies;
const clock = new DanmakuClock(), timeline = new DanmakuTimeline();
const measured = new DanmakuCache(2048);
let spareBitmap;
const sprites = new DanmakuCache(20 * 1024 * 1024, sprite=>{
  const {bitmap}=sprite;
  // Active entries may hold a shortcut to the sprite. Revoke it before the
  // texture is closed or the canvas is recycled for different text.
  sprite.bitmap=null;
  if (bitmap.close) bitmap.close();
  else if (bitmap.width*bitmap.height<=65536) spareBitmap=bitmap;
});
const MAX_BITMAP_UPLOADS = 128;
let framePresented=false, awaitingPresentation=false;
const FIRST_FRAME_BUDGET_MS=50;
let firstFrameDeadline=0;
let surface, canTransfer = typeof OffscreenCanvas!=='undefined' && typeof OffscreenCanvas.prototype.transferToImageBitmap==='function';
const metricsEnabled = new URLSearchParams(location.search).get('qaMetrics') === '1';
let context, observer, raf = 0, videoFrame = 0, width = 0, height = 0, scale = 1;
let layout = new Map(), boundVideo, motionPreference, buffering = false, disposed = false;
let visibleDanmaku = [];
// Position is refreshed per frame. All other sprite geometry follows the
// immutable layout entry and is no longer rebuilt every animation frame.
const draws = new WeakMap();
function drawInfo(comment) {
  let info = draws.get(comment);
  if (!info) {
    const key=spriteKey(comment), width=(Math.ceil(comment.paintWidth??comment.textWidth)+8)*scale;
    const height=(Math.ceil((comment.fontSize??geometry.size)*1.8)+8)*scale;
    const oversize=width*height*4>sprites.maxCost || width>32760 || height>32760;
    info={key,color:key.slice(0,7),comment,w:Math.ceil(width),h:Math.ceil(height),oversize,x:0};
    draws.set(comment,info);
  }
  return info;
}
let geometry=danmakuGeometry(720,props.style);
let lastPaint = 0, lastMediaTime = 0, nextFrameAt = 0;
let stats = { frames: 0, drawMs: 0, maxDrawMs: 0, rasterMisses: 0, measuredMisses: 0, active: 0, lateFrames: 0, minClockStep: Infinity, maxClockStep: 0, since: performance.now() };
const events = ['play', 'pause', 'playing', 'waiting', 'seeking', 'seeked', 'loadedmetadata', 'loadeddata', 'resize', 'ratechange', 'ended', 'emptied', 'timeupdate'];

function rebuild(reset = false) {
  if (!context) return;
  context.font = fontAt(geometry.size);
  layout = layoutDanmaku(props.messages.map(m=>({...applyMessageEdit(m,props.messageEdits),highlighted:props.highlighted?.has(m.id)===true})), {
    width, height, clipTop:geometry.clipTop,clipBottom:geometry.clipBottom,fontSize:geometry.size,lineHeight:geometry.lineHeight,top:geometry.top,maxLanes:geometry.lanes,exportLayout:true,font:props.font,duration:danmakuDuration(props.style),previous: reset ? new Map() : layout,
    highlightStyle:props.highlightStyle,
    measure(text,size) {
      const key=size+':'+text,existing = measured.get(key);
      if (existing !== undefined) return existing;
      stats.measuredMisses++;
      context.font=fontAt(size);return measured.set(key, context.measureText(text).width);
    }
  });
  timeline.set(layout); requestPaint();
}

function spriteKey(comment) {
  const color = '#' + ((Number.isFinite(comment.renderColor)?comment.renderColor:Number(comment.color)||16777215) & 0xffffff).toString(16).padStart(6, '0');
  // Final text already includes nicknames and edits. The glow can change
  // independently of the fill, even when the highlight uses the same RGB.
  const glow=comment.highlighted ? highlightGlow.value : '';
  return color + ':' + (comment.fontSize ?? geometry.size) + ':' + glow + ':' + comment.text;
}
const fontAt=size=>`${fontStyle} ${size}px ${fontFamilies}`;
function paintText(brush, comment, color, x, y) {
  brush.font = fontAt(comment.fontSize ?? geometry.size);
  brush.textBaseline = 'top';
  brush.lineJoin = 'round';
  if (comment.highlighted) {
    const glow = highlightGlow.value;
    if (glow) {
      brush.lineWidth = 7.5;
      brush.strokeStyle = glow + '44';
      brush.strokeText(comment.text, x, y);
    }
  }
  brush.lineWidth = 5.5;
  brush.strokeStyle = 'rgba(23, 19, 21, .38)';
  brush.strokeText(comment.text, x, y);
  brush.lineWidth = 2.2;
  brush.strokeStyle = 'rgba(17, 17, 17, .68)';
  brush.strokeText(comment.text, x, y);
  brush.fillStyle = color;
  brush.fillText(comment.text, x, y);
}
function rasterize({key,comment,w,h,color},protectedKeys,transfer) {
  const paint=target=>{
    // A recycled canvas must start with a clean bitmap and default styles.
    // Avoid reallocating its backing store twice on every cache miss.
    const resize=target.width!==w || target.height!==h;
    if (target.width!==w) target.width=w;
    if (target.height!==h) target.height=h;
    const brush=target.getContext('2d');
    if (!resize) {
      if (brush.reset) brush.reset();
      else target.width=w;
    }
    brush.setTransform(scale,0,0,scale,0,0);
    paintText(brush,comment,color,4,4);
    return brush;
  };
  // Submit immutable bitmaps to the browser compositor without reading
  // pixels back. Use the original document canvas for custom fonts, very
  // large glyphs, over-budget frames and browsers without texture transfer.
  let bitmap;
  if (canTransfer && transfer) {
    try {
      surface??=new OffscreenCanvas(w,h);
      const brush=paint(surface);
      if (!brush.isContextLost?.()) bitmap=surface.transferToImageBitmap();
    } catch { canTransfer=false;surface=undefined; }
  }
  if (!bitmap) {
    bitmap=spareBitmap||document.createElement('canvas');
    spareBitmap=undefined;
    paint(bitmap);
  }
  stats.rasterMisses++;
  const sprite=sprites.set(key,{bitmap,width:w/scale,height:h/scale},w*h*4,protectedKeys);
  if (!sprites.entries.has(key)) {
    sprite.transient=true;
    if (!bitmap.close) spareBitmap=bitmap;
  }
  return sprite;
}

function isMoving() {
  const player = boundVideo;
  return !!player && props.enabled && !props.loading && !buffering && !document.hidden && !player.paused && !player.ended && !player.seeking && player.readyState >= 2;
}
function resetClock() {
  const running=isMoving();
  awaitingPresentation=running && !!boundVideo?.requestVideoFrameCallback;
  clock.reset(boundVideo?.currentTime || 0, performance.now(), { running, rate: boundVideo?.playbackRate || 1 });
  lastPaint = 0; lastMediaTime = 0; nextFrameAt = 0;
}
function queueVideoFrame() {
  const player = boundVideo;
  if (videoFrame || !isMoving() || !player?.requestVideoFrameCallback) return;
  videoFrame = player.requestVideoFrameCallback((now, metadata) => {
    videoFrame = 0;
    if (player !== boundVideo || disposed) return;
    framePresented=true;
    awaitingPresentation=false;
    if (isMoving()) clock.sample(metadata.mediaTime, Number.isFinite(metadata.expectedDisplayTime) ? metadata.expectedDisplayTime : now);
    queueVideoFrame();
  });
}
function cancelVideoFrame() {
  if (videoFrame && boundVideo?.cancelVideoFrameCallback) boundVideo.cancelVideoFrameCallback(videoFrame);
  videoFrame = 0;
}
function reportMetrics(now, started, time, active) {
  if (!metricsEnabled) return;
  const draw = performance.now() - started;
  stats.frames++; stats.drawMs += draw; stats.maxDrawMs = Math.max(stats.maxDrawMs, draw); stats.active = active;
  if (lastPaint && clock.running) {
    const step = time - lastMediaTime, interval = now - lastPaint;
    stats.lateFrames += interval > 1500 / normalizedDanmakuStyle(props.style).fps ? 1 : 0;
    stats.minClockStep = Math.min(stats.minClockStep, step); stats.maxClockStep = Math.max(stats.maxClockStep, step);
  }
  lastPaint = now; lastMediaTime = time;
  if (now - stats.since < 1000) return;
  canvas.value.dataset.danmakuMetrics = JSON.stringify({
    frames: stats.frames, averageDrawMs: +(stats.drawMs / stats.frames).toFixed(3), maxDrawMs: +stats.maxDrawMs.toFixed(3),
    active, cachedSprites: sprites.entries.size, spriteMiB: +(sprites.cost / 1024 / 1024).toFixed(2),
    rasterMisses: stats.rasterMisses, measuredMisses: stats.measuredMisses, lateFrames: stats.lateFrames,
    minClockStep: Number.isFinite(stats.minClockStep) ? +stats.minClockStep.toFixed(5) : null, maxClockStep: +stats.maxClockStep.toFixed(5),
    clockSource: boundVideo?.requestVideoFrameCallback ? 'video-frame + RAF' : 'media-time + RAF'
  });
  stats = { frames: 0, drawMs: 0, maxDrawMs: 0, rasterMisses: 0, measuredMisses: 0, active: 0, lateFrames: 0, minClockStep: Infinity, maxClockStep: 0, since: now };
}

function syncVisibleDanmaku(ids = []) {
  if (ids.length === visibleDanmaku.length && ids.every((id, index) => id === visibleDanmaku[index])) return;
  visibleDanmaku = ids;
  emit('visible-danmaku', new Set(ids));
}

// Before the first decoded frame keep the original paint loop and its
// document canvases. Do not initialize an extra surface during startup.
// Both renderers share the same layout, clock, sprite keys and memory budget.
function initialSprite(comment, protectedKeys) {
  const key = spriteKey(comment), color = key.slice(0,7);
  const cached = sprites.get(key);
  if (cached) return cached;
  const bitmap = spareBitmap || document.createElement('canvas'); spareBitmap = undefined;
  const cssWidth = Math.ceil(comment.paintWidth??comment.textWidth) + 8, cssHeight = Math.ceil((comment.fontSize??geometry.size)*1.8)+8;
  bitmap.width = Math.ceil(cssWidth * scale); bitmap.height = Math.ceil(cssHeight * scale);
  const brush = bitmap.getContext('2d');
  brush.setTransform(scale, 0, 0, scale, 0, 0);
  paintText(brush, comment, color, 4, 4);
  stats.rasterMisses++;
  const sprite = sprites.set(key, { bitmap, width: bitmap.width / scale, height: bitmap.height / scale }, bitmap.width * bitmap.height * 4, protectedKeys);
  if (!sprites.entries.has(key)) spareBitmap = bitmap;
  return sprite;
}

function paintInitialFrame(time,visibleIds) {
  const visible = [], protectedKeys = new Set();
  for (const comment of timeline.at(time)) {
    if (props.excluded?.has(comment.id) || (motionPreference?.matches && time - comment.time > 4)) continue;
    const x = motionPreference?.matches ? 20 : commentX(comment, time, width);
    const paintedWidth = Math.ceil((Math.ceil(comment.paintWidth??comment.textWidth)+8)*scale)/scale;
    if (x - 4 >= width || x - 4 + paintedWidth <= 0) continue;
    visible.push({comment,x}); protectedKeys.add(spriteKey(comment));
    if (geometry.opacity > 0) visibleIds.push(comment.id);
  }
  for (const {comment,x} of visible) {
    const size=comment.fontSize??geometry.size,pixelWidth=(Math.ceil(comment.paintWidth??comment.textWidth)+8)*scale,pixelHeight=(Math.ceil(size*1.8)+8)*scale;
    // Large base fonts combined with 3x highlights can exceed canvas limits.
    // Paint those few comments directly instead of allocating a huge sprite.
    if(pixelWidth*pixelHeight*4>sprites.maxCost||pixelWidth>32760||pixelHeight>32760){
      paintText(context, comment, spriteKey(comment).slice(0, 7), x, comment.y);
      continue;
    }
    const sprite = initialSprite(comment, protectedKeys);
    context.drawImage(sprite.bitmap, x - 4, comment.y - 4, sprite.width, sprite.height);
  }
  return visible.length;
}

function paintPresentedFrame(time,visibleIds) {
  let visibleCost=0, protectedKeys;
  const visible=[];
  for (const comment of timeline.at(time)) {
    if (props.excluded?.has(comment.id) || (motionPreference?.matches && time - comment.time > 4)) continue;
    const x=motionPreference?.matches ? 20 : commentX(comment,time,width);
    const info=drawInfo(comment);
    if(x-4>=width || x-4+info.w/scale<=0)continue;
    info.x=x;
    visible.push(info);
    visibleCost+=info.w*info.h*4;
    if (geometry.opacity>0) visibleIds.push(comment.id);
  }
  // Limit texture uploads on a seek. All remaining glyphs are still
  // composited in this frame, using the same document canvas path.
  let uploads=canTransfer && !customFace && !props.font?.id &&
    visibleCost<=sprites.maxCost ? MAX_BITMAP_UPLOADS : 0;
  for (const info of visible) {
    const {key,comment,x}=info;
    if (info.oversize) {
      paintText(context,comment,info.color,x,comment.y);
    } else {
      // Protect visible entries on a miss only. Cache hits allocate no set.
      let sprite=info.sprite;
      if (!sprite?.bitmap) {
        sprite=sprites.get(key);
        if (!sprite) {
          protectedKeys??=new Set(visible.map(item=>item.key));
          sprite=rasterize(info,protectedKeys,uploads>0);
          if (uploads>0) uploads--;
        }
        if (!sprite.transient) info.sprite=sprite;
      }
      try { context.drawImage(sprite.bitmap,x-4,comment.y-4,sprite.width,sprite.height); }
      finally { if (sprite.transient) sprite.bitmap.close?.(); }
    }
  }
  return visible.length;
}

function paint(now) {
  raf = 0;
  if (!context || disposed) return;
  const moving = isMoving(), interval = 1000 / normalizedDanmakuStyle(props.style).fps;
  // A paused dense frame is already on screen. Don't submit hundreds of
  // sprites again before the player presents any new picture. Bound the
  // wait for browsers which advertise a frame callback but never fire it.
  if (firstFrameDeadline && moving && awaitingPresentation && !framePresented &&
      performance.now()<firstFrameDeadline) {
    raf=requestAnimationFrame(paint);
    return;
  }
  firstFrameDeadline=0;
  if(moving && now < nextFrameAt - 1){raf = requestAnimationFrame(paint);return;}
  nextFrameAt = moving ? now + interval - (nextFrameAt ? Math.max(0, now - nextFrameAt) % interval : 0) : 0;
  const started = metricsEnabled ? performance.now() : 0;
  // The fitted video can start between canvas pixels. Clear in device
  // coordinates so antialiased text at an edge cannot accumulate there.
  context.save();
  context.resetTransform();
  context.clearRect(0, 0, canvas.value.width, canvas.value.height);
  context.restore();
  const player = boundVideo;
  if (!props.enabled || props.loading || !player || player.readyState < 2 || document.hidden) {
    syncVisibleDanmaku();
    return;
  }
  if (clock.running !== moving) resetClock();
  if (moving && !player.requestVideoFrameCallback) clock.sample(player.currentTime, now);
  const time = props.base + (moving ? clock.at(now) : player.currentTime);
  context.save();context.beginPath();context.rect(0,geometry.clipTop,width,geometry.clipBottom-geometry.clipTop);context.clip();context.globalAlpha=geometry.opacity;
  const visibleIds=[];
  const active=framePresented && !awaitingPresentation
    ? paintPresentedFrame(time,visibleIds)
    : paintInitialFrame(time,visibleIds);
  context.restore();
  syncVisibleDanmaku(visibleIds);
  reportMetrics(now, started, time, active);
  if (moving) { queueVideoFrame(); raf = requestAnimationFrame(paint); }
}

function schedulePaint() { if (!disposed && !raf) raf = requestAnimationFrame(paint); }
function requestPaint() { firstFrameDeadline=0; schedulePaint(); }
function playbackEvent(event) {
  if (event.type==='emptied' || event.type==='loadedmetadata') framePresented=false;
  if (event.type==='timeupdate' && isMoving() && !boundVideo.requestVideoFrameCallback) framePresented=true;
  if(['loadedmetadata','loadeddata','resize'].includes(event.type))resize();
  if (event.type === 'waiting' || event.type === 'seeking' || event.type === 'emptied') buffering = true;
  else if (event.type === 'playing' || event.type === 'seeked' || event.type === 'loadeddata') buffering = false;
  if (event.type !== 'timeupdate') resetClock();
  if (!isMoving()) cancelVideoFrame();
  // Only coalesce the initial play/playing pair. A pending resize, seek,
  // edit or visibility change must always get its own immediate paint.
  if ((event.type==='play'||event.type==='playing') && awaitingPresentation &&
      !framePresented && visibleDanmaku.length>=128) {
    if (!raf) firstFrameDeadline=performance.now()+FIRST_FRAME_BUDGET_MS;
    schedulePaint();
  } else requestPaint();
  queueVideoFrame();
}
function visibilityChanged() { cancelVideoFrame(); resetClock(); requestPaint(); queueVideoFrame(); }
function bind(player) {
  cancelVideoFrame();
  if (boundVideo) for (const event of events) boundVideo.removeEventListener(event, playbackEvent);
  framePresented=false; boundVideo = player; buffering = false;
  if (player) for (const event of events) player.addEventListener(event, playbackEvent);
  resize();resetClock(); requestPaint(); queueVideoFrame();
}
function resize() {
  if(!canvas.value||!context)return;
  const box = canvas.value.getBoundingClientRect(),dpr=Math.min(devicePixelRatio||1,2);
  if(!box.width||!box.height)return;
  const frameWidth=boundVideo?.videoWidth||1280,frameHeight=boundVideo?.videoHeight||720;
  const fitted=containedVideoFrame(box.width,box.height,frameWidth,frameHeight),newScale=fitted.scale*dpr;
  if(width===frameWidth&&height===frameHeight&&scale===newScale&&canvas.value.width===Math.round(box.width*dpr)&&canvas.value.height===Math.round(box.height*dpr))return;
  if (scale !== newScale) sprites.clear();
  width=frameWidth;height=frameHeight;scale=newScale;
  canvas.value.width=Math.round(box.width*dpr);canvas.value.height=Math.round(box.height*dpr);
  context.setTransform(scale,0,0,scale,fitted.left*dpr,fitted.top*dpr);
  updateStyle();
}
let fontGeneration=0,customFace;
function updateStyle(){
  geometry=danmakuGeometry(height||720,props.style);
  const style=`${props.font?.italic?'italic ':''}${props.font?.bold?'700':'400'}`;
  const families=customFace ? `"${customFace.family}", ${defaultFamilies}` : defaultFamilies;
  // Size is already part of both cache keys. Only a change to the actual
  // typeface invalidates other sizes, which can share the same byte budget.
  if(fontStyle!==style || fontFamilies!==families){
    fontStyle=style; fontFamilies=families;
    measured.clear(); sprites.clear();
  }
  rebuild(true);
}
async function changeFont(value){
  const generation=++fontGeneration;let face;
  try{if(value?.id){face=new FontFace('Caibo_'+value.id,`url("${value.url}")`);await face.load();}}
  catch{if(generation!==fontGeneration||disposed)return;canvas.value?.dispatchEvent(new CustomEvent('font-error',{bubbles:true}));return;}
  if(disposed||generation!==fontGeneration)return;
  if(customFace)document.fonts.delete(customFace);customFace=face;
  if(face)document.fonts.add(face);
  updateStyle();
}
watch(() => props.font?.id,()=>changeFont(props.font),{immediate:true});
watch([()=>props.style?.size,()=>props.style?.opacity,()=>props.style?.speed,()=>props.style?.areaTop,()=>props.style?.areaHeight,()=>props.font?.advanceRatio],updateStyle);
watch(() => props.style?.fps, () => {resetClock();requestPaint();});
watch(() => props.video, bind);
watch(() => props.messages, () => rebuild());
// Relayout all lanes, but only rasterize the glyphs whose appearance changed.
watch([()=>props.highlighted,()=>JSON.stringify(props.highlightStyle),()=>props.messageEdits],()=>rebuild(true));
watch(() => [props.base, props.enabled, props.loading], () => { cancelVideoFrame(); resetClock(); requestPaint(); queueVideoFrame(); });
watch(() => props.excluded, requestPaint);
onMounted(() => {
  context = canvas.value.getContext('2d', { alpha: true });
  observer = new ResizeObserver(resize); observer.observe(canvas.value);
  motionPreference = matchMedia('(prefers-reduced-motion: reduce)'); motionPreference.addEventListener('change', requestPaint);
  document.addEventListener('visibilitychange', visibilityChanged); bind(props.video); resize();
});
onBeforeUnmount(() => {
  syncVisibleDanmaku();
  disposed = true; fontGeneration++;if(customFace)document.fonts.delete(customFace);bind(null); cancelAnimationFrame(raf); observer?.disconnect(); sprites.clear(); measured.clear(); spareBitmap = undefined; surface=null;
  document.removeEventListener('visibilitychange', visibilityChanged); motionPreference?.removeEventListener('change', requestPaint);
});
</script>

<template><canvas ref="canvas" class="danmaku-canvas" aria-hidden="true" /></template>
<style scoped>.danmaku-canvas{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;contain:strict;z-index:2}</style>
