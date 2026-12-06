import {lastPreviewFrame,videoFrameRate} from '../shared/preview-position.js';
import {sourcePlaybackEnd} from '../shared/recording-seams.js';

export function formatVideoTime(value) {
  const number = Number(value);
  const seconds = Number.isFinite(number) ? Math.max(0, number) : 0;
  const wholeSeconds = Math.round(seconds);
  return [Math.floor(wholeSeconds / 3600), Math.floor(wholeSeconds / 60) % 60, wholeSeconds % 60]
    .map(part => String(part).padStart(2, '0')).join(':');
}

// Preserve frame identity for marker validation and legacy timecode input,
// including fractional rates such as 29.97 fps.
export function formatFrameTime(value, fps) {
  const rate=videoFrameRate(fps),time=Number.isFinite(value)?Math.max(0,value):0;
  const frame=Math.round(time*rate),second=Math.floor(frame/rate+1e-9);
  const within=frame-Math.ceil(second*rate-1e-8);
  return formatVideoTime(second)+':'+String(within).padStart(2,'0');
}

export function frameTimePosition(second, frame, fps) {
  const rate=videoFrameRate(fps),first=Math.ceil(second*rate-1e-8);
  if(!Number.isSafeInteger(second)||second<0||!Number.isSafeInteger(frame)||frame<0||first+frame>=Math.ceil((second+1)*rate-1e-8))return NaN;
  return (first+frame)/rate;
}

export function formatClipDuration(value) {
  return value>0&&value<1-.000001?'< '+formatVideoTime(1):formatVideoTime(value);
}

export function sumRangeDuration(ranges) {
  return ranges.reduce((total,{start,end})=>total+(end-start),0);
}

// Seek to a decodable frame at the indexed tail; the exclusive edge can
// contain only audio or no frame, so leave at most one frame of headroom.
export function latestPreviewPosition(sources, duration) {
  let latest=null,end=0;
  for(const source of sources){
    const stop=Math.min(duration,sourcePlaybackEnd(source));
    if(stop>source.start&&stop>end){latest=source;end=stop;}
  }
  return latest?lastPreviewFrame(latest,end):null;
}
