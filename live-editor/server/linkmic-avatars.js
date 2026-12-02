import { overlayTimeExpression } from './overlay-time.js';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isRadioStage, linkmicCards, radioColors } from '../shared/linkmic-labels.js';
import {radioIdentity} from '../shared/radio-layout.js';
import {radioSeatBasesAss} from './linkmic-captions.js';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const LIMIT=1024*1024;
export function safeAvatarUrl(value) {
  try {
    const u=new URL(value);
    return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&
      /^(?:[a-z0-9-]+\.)+(?:douyinpic\.com|byteimg\.com)$/.test(u.hostname)?u.href:'';
  }catch{return '';}
}
export function avatarUrl(user) {
  for(const field of ['avatar_medium','avatar_thumb']) {
    const urls=user?.[field]?.url_list;
    if(Array.isArray(urls))for(const url of urls.slice(0,5))if(safeAvatarUrl(url))return safeAvatarUrl(url);
  }
  return '';
}
export async function downloadAvatar(url,{request=fetch,signal}={}) {
  if(!safeAvatarUrl(url))throw new Error('头像地址无效。');
  const response=await request(url,{redirect:'error',signal,headers:{Accept:'image/png,image/jpeg,image/webp'}});
  if(!response.ok||Number(response.headers.get('content-length'))>LIMIT){
    await response.body?.cancel().catch(()=>{});
    throw new Error('头像暂不可用。');
  }
  const reader=response.body?.getReader();if(!reader)throw new Error('头像为空。');
  let size=0;const chunks=[];
  try {
    while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;
      if(size>LIMIT)throw new Error('头像过大。');chunks.push(value);}
  }finally{await reader.cancel().catch(()=>{});}
  const bytes=Buffer.concat(chunks);
  const png=bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const jpeg=bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
  const webp=bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP';
  if(!png&&!jpeg&&!webp)throw new Error('头像格式无效。');
  return bytes;
}
// Store a small, decoded PNG rather than serving arbitrary remote image bytes.
// The circular alpha is shared by preview and export, including offline playback.
export function normalizeAvatar(bytes,ffmpeg,signal) {
  return new Promise((resolve,reject)=>{
    const child=execFile(ffmpeg,['-v','error','-threads','1','-protocol_whitelist','pipe','-f','image2pipe',
      '-max_pixels','4194304','-i','pipe:0','-frames:v','1','-filter_threads','1',
      '-vf',"scale=128:128:force_original_aspect_ratio=increase,crop=128:128,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lte(pow(X-63.5,2)+pow(Y-63.5,2),4096),255,0)'",
      '-c:v','png','-f','image2pipe','pipe:1'],{encoding:'buffer',maxBuffer:256*1024,timeout:8000,signal},
    (error,stdout)=>error?reject(error):resolve(stdout));
    child.stdin.on('error',()=>{});child.stdin.end(bytes);
  });
}
export class LinkmicAvatars {
  constructor(store,{ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',request=fetch,normalize=normalizeAvatar}={}) {
    this.store=store;this.ffmpeg=ffmpeg;this.request=request;this.normalize=normalize;
  }
  async capture(source,channel,person,signal) {
    const url=safeAvatarUrl(person.avatarUrl);if(!url)return;
    const key=hash(url),old=this.store.get('SELECT avatar,avatar_key FROM linkmic_people WHERE source=? AND channel=? AND link_id=?',source.id,channel,person.linkId);
    if(old?.avatar&&old.avatar_key===key)return;
    const bounded=signal?AbortSignal.any([signal,AbortSignal.timeout(12000)]):AbortSignal.timeout(12000);
    const bytes=await downloadAvatar(url,{request:this.request,signal:bounded});
    const png=await this.normalize(bytes,this.ffmpeg,bounded);
    if(bounded.aborted||!this.store.session(source.session))return;
    const id=hash(png);
    this.store.transaction(()=>{
      this.store.run('INSERT OR IGNORE INTO linkmic_avatars(source,hash,png) VALUES(?,?,?)',source.id,id,png);
      this.store.run('UPDATE linkmic_people SET avatar=?,avatar_key=? WHERE source=? AND channel=? AND link_id=? AND id=?',id,key,source.id,channel,person.linkId,person.id);
    });
  }
}

// A filter fragment with one open video input/output, usable in both -vf and
// complex dual-export graphs. Group repeated SEI intervals to decode each image once.
export function radioBackdropFilter(events,{base=0,from=0,to=Infinity}={}) {
  const intervals=events.filter(isRadioStage).map(event=>[Math.max(from,event.time)-base,Math.min(to,event.end)-base]).filter(([a,b])=>b>a);
  if(!intervals.length)return '';
  const enable=overlayTimeExpression(intervals,4);
  return [`drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='${enable}'`,
    `drawbox=x='max(0,(iw-ih*9/16)/2)':y='max(0,(ih-iw*16/9)/2)':w='min(iw,ih*9/16)':h='min(ih,iw*16/9)':color=0x${radioColors.background.slice(1)}:t=fill:enable='${enable}'`].join(',');
}

// Use the recorded layout time for both position and scale.
function avatarCoordinate(spans,key) {
  const changes=spans.filter((span,index)=>!index||span[key]!==spans[index-1][key]);
  function build(start,end){
    if(end-start===1)return String(changes[start][key]);
    const middle=Math.floor((start+end)/2);
    return `if(lt(t,${changes[middle].start.toFixed(4)}),${build(start,middle)},${build(middle,end)})`;
  }
  return build(0,changes.length);
}

export const avatarBudgetExceeded='LINKMIC_AVATAR_BUDGET';
// A dual export can open two graphs in the same process. Leave room for
// source, output and other overlays under the 256-descriptor desktop limit.
const maxAvatarInputs=48;

export async function avatarFilter(store,events,width,height,workDir,{base=0,from=0,to=Infinity,sourceWidth=width,sourceHeight=height,prefix='mic'}={}) {
  const cards=new Map();
  let photoInputs=0;
  for(const event of events)for(const g of linkmicCards(event,width,height,sourceWidth,sourceHeight)) {
    const start=Math.max(from,event.time)-base,end=Math.min(to,event.end)-base;
    if(!g?.audioOnly||end<=start)continue;
    const avatar=g.person?.avatar;
    if(g.radio&&!avatar)continue;
    const size=Math.max(1,Math.round(g.avatarSize));
    const key=JSON.stringify(g.radio?[event.source,avatar,radioIdentity(g.person)||g.position]:
      [event.source,avatar,g.left,g.top,g.right,g.bottom]);
    if(!cards.has(key)){
      if (/^[a-f0-9]{64}$/.test(avatar||'') && ++photoInputs>maxAvatarInputs)
        throw Object.assign(new Error('当前区间的连麦头像较多，需要分段导出。'),{code:avatarBudgetExceeded, splitAt:event.time});
      cards.set(key,{g,source:event.source,avatar,size,spans:[]});
    }
    const spans=cards.get(key).spans,last=spans.at(-1),x=Math.round(g.avatarX),y=Math.round(g.avatarY);
    if(last&&start<=last.end+.00001&&last.x===x&&last.y===y&&last.size===size)last.end=Math.max(last.end,end);
    else spans.push({start,end,x,y,size});
  }
  const filters=[],written=new Set();let n=0;
  const bases=radioSeatBasesAss(events,width,height,{base,from,to,sourceWidth,sourceHeight});
  if(bases){
    const file=prefix+'-radio-bases.ass';
    await fs.writeFile(path.join(workDir,file),bases);
    filters.push('ass='+file);
  }
  for(const {g,source,avatar,size,spans} of cards.values()) {
    const enable=overlayTimeExpression(spans.map(({start,end})=>[start,end]),4);
    if(!g.radio)filters.push(`drawbox=x=${Math.round(g.left)}:y=${Math.round(g.top)}:w=${Math.round(g.right-g.left)}:h=${Math.round(g.bottom-g.top)}:color=0x35353d@0.80:t=fill:enable='${enable}'`);
    if(!/^[a-f0-9]{64}$/.test(avatar||''))continue;
    const file=`avatar-${avatar}.png`,id=prefix+(n++);
    if(!written.has(file)){
      const png=store.get('SELECT png FROM linkmic_avatars WHERE source=? AND hash=?',source,avatar)?.png;
      if(!png)continue;
      await fs.writeFile(path.join(workDir,file),png);
      written.add(file);
    }
    const movingScale=spans.some(span=>span.size!==size);
    const scale=movingScale
      ? `loop=loop=-1:size=1:start=0,settb=1/60000,setpts=N*1000,scale=w='${avatarCoordinate(spans,'size')}':h=ow:eval=frame`
      : `scale=${size}:${size}`;
    filters.push(`null[${id}v];movie=${file}:dec_threads=1,${scale}[${id}a];[${id}v][${id}a]overlay=x='${avatarCoordinate(spans,'x')}':y='${avatarCoordinate(spans,'y')}':eof_action=repeat${movingScale?':shortest=1':''}:enable='${enable}'`);
  }
  return filters.join(',');
}
