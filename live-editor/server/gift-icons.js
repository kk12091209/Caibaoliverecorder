import { overlayTimeExpression } from './overlay-time.js';
import {giftIconKey,officialById,officialIcon,officialUrls} from './official-gifts.js';
import {GiftIconArchive} from './gift-icon-archive.js';
import {crc32} from 'node:zlib';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {safeGiftIcon,giftSegments} from './gifts.js';
import {giftGeometry} from '../shared/gifts.js';
export {giftIconKey};
// A truncated cache file must not become a fatal FFmpeg movie input. Accept
// both the old 96px PNGs and current thumbnails without resizing on upgrade.
function intactPng(png){
  if(png.length<45||png.length>128*1024||png.toString('hex',0,8)!=='89504e470d0a1a0a')return false;
  let pixels=false;
  for(let i=8;i+12<=png.length;){
    const end=i+8+png.readUInt32BE(i),kind=png.toString('ascii',i+4,i+8);
    if(end+4>png.length||png.readUInt32BE(end)!==crc32(png.subarray(i+4,end)))return false;
    if(i===8&&(kind!=='IHDR'||end!==29||png.readUInt32BE(16)*png.readUInt32BE(20)>4194304))return false;
    if(kind==='IDAT')pixels=true;
    if(kind==='IEND')return pixels&&end+4===png.length;
    i=end+4;
  }
  return false;
}
async function boundedBody(response,maximum){
  if(!response.ok||Number(response.headers.get('content-length'))>maximum){await response.body?.cancel();throw new Error('礼物图标暂不可用。');}
  const reader=response.body?.getReader();if(!reader)throw new Error('礼物图标为空。');
  const chunks=[];let length=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>maximum)throw new Error('礼物图标过大。');chunks.push(value);}}
  finally{await reader.cancel().catch(()=>{});}
  return Buffer.concat(chunks);
}
export function normalizeGiftIcon(bytes,ffmpeg,signal){return new Promise((resolve,reject)=>{
  const child=execFile(ffmpeg,['-v','error','-threads','1','-protocol_whitelist','pipe','-f','image2pipe','-max_pixels','4194304','-i','pipe:0','-frames:v','1','-filter_threads','1',
    '-vf','format=rgba,scale=64:64:force_original_aspect_ratio=decrease,pad=64:64:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba','-c:v','png','-compression_level','9','-f','image2pipe','pipe:1'],{encoding:'buffer',maxBuffer:128*1024,timeout:5000,signal},(e,out)=>e||!out?.length?reject(e||Error('图标为空')):resolve(out));
  child.stdin.on('error',()=>{});child.stdin.end(bytes);
});}
const catalogSetting='bilibili-gift-index';
const catalogId=g=>g.type==='guard'?g.name:String(g.giftId);
export class GiftIcons{
  constructor(store,{ffmpeg='ffmpeg',request=fetch,normalize=normalizeGiftIcon}={}){
    this.store=store;this.ffmpeg=ffmpeg;this.request=request;this.normalize=normalize;
    this.pending=new Map();this.abort=new AbortController();
    this.catalog=new Map();this.urls=new Map();
    const saved=store.setting(catalogSetting);
    this.synced=saved?.updated||0;
    this.catalogUntil=0;
    for(const row of saved?.rows??[])this.index(row);
    this.archive=new GiftIconArchive(this);
  }
  close(){this.closed=true;this.archive.close();this.abort.abort();}
  index(g){
    const key=catalogId(g),original=officialById.get(key);
    if(!g.name||!safeGiftIcon(g.icon))return;
    if(original?.name===g.name&&officialIcon(original)===g.icon){
      this.catalog.delete(key);return;
    }
    this.catalog.set(key,g);
    this.urls.set(giftIconKey(g.icon),g.icon);
  }
  // Keep deltas across releases, including seasonal gifts no longer listed.
  async refresh(unknown=false){
    if(this.closed)return false;
    if(this.catalogWork)return this.catalogWork;
    const now=Date.now();
    if(now<this.catalogUntil||(!unknown&&now-this.synced<6*3600000))return false;
    this.catalogUntil=now+600000;
    this.catalogWork=this.downloadCatalog().catch(()=>false).finally(()=>{this.catalogWork=null;});
    return this.catalogWork;
  }
  async downloadCatalog(){
    const response=await this.request('https://api.live.bilibili.com/xlive/web-room/v1/giftPanel/giftConfig?platform=pc&source=live',
      {redirect:'error',signal:AbortSignal.any([this.abort.signal,AbortSignal.timeout(8000)])});
    const {data}=JSON.parse((await boundedBody(response,4*1024*1024)).toString());
    if(this.closed||!Array.isArray(data?.list)||!data.list.length)return false;
    for(const g of data.list.slice(0,4096)){
      if(!/^\d{1,20}$/.test(g?.id)||typeof g.name!=='string')continue;
      this.index({platform:'bilibili',type:'gift',name:g.name.slice(0,200),giftId:String(g.id),icon:safeGiftIcon(g.img_basic)});
    }
    for(const g of data.guard_resources??[]){
      if(!['舰长','提督','总督'].includes(g?.name))continue;
      this.index({platform:'bilibili',type:'guard',name:g.name,giftId:'',icon:safeGiftIcon(g.img)});
    }
    this.synced=Date.now();
    this.store.setting(catalogSetting,{updated:this.synced,rows:[...this.catalog.values()]});
    return true;
  }
  resolve(g){
    return (g.platform==='bilibili'&&this.catalog.get(catalogId(g))?.icon)||officialIcon(g)||this.remembered(g);
  }
  // Queue metadata atomically with the chat batch; only the background worker
  // contacts a platform. A rolled-back batch cannot leave phantom gifts.
  observe(g,historical=false){
    if(this.closed||g.type==='sc')return;
    const url=(g.icon&&safeGiftIcon(g.icon))||this.resolve(g);
    const id=g.giftId||`name:${g.name}`;
    const missing=!url&&g.platform==='bilibili'&&g.type==='gift'&&/^\d+$/.test(g.giftId);
    this.store.run(`INSERT INTO gift_sources(platform,type,gift_id,name,icon,key) VALUES(?,?,?,?,?,?)
      ON CONFLICT(platform,type,gift_id) DO UPDATE SET icon=excluded.icon,key=excluded.key,name=excluded.name
      WHERE (gift_sources.icon='' OR ?=0) AND excluded.icon<>'' AND
        (gift_sources.icon<>excluded.icon OR gift_sources.name<>excluded.name)`,
    g.platform,g.type,id,g.name,url,url?giftIconKey(url):'',Number(historical));
    this.archive.enqueue(url,missing?String(g.giftId):'');
  }
  async enrich(gifts){
    if(this.closed)return gifts;
    for(const g of gifts)if(!g.icon&&g.type!=='sc'){
      const url=this.resolve(g);
      if(url){g.icon=url;g.iconUrl=`/api/gift-icons/${giftIconKey(url)}.png`;}
    }
    const missing=g=>g.platform==='bilibili'&&g.type==='gift'&&g.giftId&&!g.icon;
    if(!gifts.some(missing))return gifts;
    await this.refresh(true);
    if(this.closed)return gifts;
    for(const g of gifts)if(missing(g)&&this.catalog.has(g.giftId)){
      g.icon=this.catalog.get(g.giftId).icon;
      g.iconUrl=`/api/gift-icons/${giftIconKey(g.icon)}.png`;
    }
    return gifts;
  }
  remembered(g){
    return this.store.get('SELECT icon FROM gift_sources WHERE platform=? AND type=? AND gift_id=?',g.platform,g.type,g.giftId||`name:${g.name}`)?.icon||'';
  }
  async get(key,{signal:callerSignal}={}){
    if(!/^[a-f0-9]{64}$/.test(key)||this.closed)return null;
    const saved=this.store.get('SELECT png FROM gift_icons WHERE key=?',key);
    if(saved){
      const png=Buffer.from(saved.png);
      if(intactPng(png))return png;
      this.store.run('DELETE FROM gift_icons WHERE key=?',key);
      this.store.run('UPDATE gift_icon_jobs SET due=0 WHERE key=?',key);
      this.archive.wake(1000);
    }
    if(this.pending.has(key))return this.pending.get(key);
    const url=officialUrls.get(key)||this.urls.get(key)||this.store.get('SELECT icon FROM gift_icon_jobs WHERE key=?',key)?.icon||
      this.store.get('SELECT icon FROM gift_sources WHERE key=?',key)?.icon||
      this.store.all("SELECT DISTINCT icon FROM gift_events WHERE icon!='' LIMIT 4096").find(g=>giftIconKey(g.icon)===key)?.icon;
    if(!url||!safeGiftIcon(url))return null;
    if(this.pending.size>=4){
      await Promise.race(this.pending.values());
      if(this.closed||callerSignal?.aborted)return null;
      return this.get(key,{signal:callerSignal});
    }
    const work=Promise.resolve().then(async()=>{try{
      const signal=AbortSignal.any([this.abort.signal,AbortSignal.timeout(8000),...(callerSignal?[callerSignal]:[])]);
      const bytes=await boundedBody(await this.request(url,{redirect:'error',signal,headers:{Accept:'image/png,image/jpeg,image/webp'}}),2*1024*1024);
      const png=await this.normalize(bytes,this.ffmpeg,signal);
      if(this.closed||!intactPng(png))return null;
      this.store.run('INSERT OR IGNORE INTO gift_icons VALUES(?,?,?)',key,png,Date.now());
      if(this.store.get('SELECT 1 FROM gift_icon_jobs WHERE key=?',key))return png;
      const budget=this.store.get(`SELECT COUNT(*) AS n,COALESCE(SUM(length(png)),0) AS bytes FROM gift_icons
        WHERE key NOT IN (SELECT key FROM gift_icon_jobs)`);
      if(budget.n>1024||budget.bytes>12*1024*1024){
        this.store.run(`DELETE FROM gift_icons WHERE key IN (SELECT key FROM
          (SELECT key,row_number() OVER win AS n,sum(length(png)) OVER win AS bytes
           FROM gift_icons WHERE key NOT IN (SELECT key FROM gift_icon_jobs) WINDOW win AS (ORDER BY updated DESC,rowid DESC))
          WHERE n>1024 OR bytes>?)`,12*1024*1024);
      }
      return png;
    }catch{return null;}finally{this.pending.delete(key);}});this.pending.set(key,work);return work;
  }
  // A recorder must never wait for a network fetch or start another icon job.
  // Use the same ordering, item and byte limits as the final export snapshot.
  cachedSnapshot(gifts){
    for(const gift of gifts)if(!gift.icon)gift.icon=this.resolve(gift)||'';
    const icons={};let bytes=0;
    for(const url of [...new Set(gifts.map(g=>g.icon).filter(Boolean))].slice(0,64)){
      const key=giftIconKey(url),row=this.store.get('SELECT png FROM gift_icons WHERE key=?',key);
      if(!row)continue;
      const png=Buffer.from(row.png);
      if(!intactPng(png)||bytes+png.length>2*1024*1024)continue;
      bytes+=png.length;icons[key]=png.toString('base64');
    }
    return icons;
  }
  async snapshot(gifts,{timeoutMs=8000}={}){
    await this.enrich(gifts);const icons={},signal=AbortSignal.timeout(timeoutMs);
    const urls=[...new Set(gifts.map(g=>g.icon).filter(Boolean))].slice(0,64);let bytes=0,cursor=0;
    // Artwork is optional: one shared deadline prevents many unavailable images
    // from holding an export submission open for minutes.
    await Promise.all(Array.from({length:Math.min(4,urls.length)},async()=>{
      while(cursor<urls.length&&!signal.aborted&&!this.closed){
        const key=giftIconKey(urls[cursor++]),png=await this.get(key,{signal});if(!png||bytes+png.length>2*1024*1024)continue;
        icons[key]=png.toString('base64');bytes+=png.length;
      }
    }));
    return icons;
  }
}
export async function giftIconFilter(gifts,icons,width,height,workDir,{base=0,from=0,to=Infinity}={}){
  const entries=new Map();
  for(const segment of giftSegments(gifts,from,to))for(const [lane,g] of segment.events.entries()){
    const key=g.icon&&giftIconKey(g.icon);if(!key||!icons?.[key])continue;
    const group=key+':'+lane;if(!entries.has(group))entries.set(group,{key,lane,intervals:[]});
    const intervals=entries.get(group).intervals,last=intervals.at(-1);
    if(last&&Math.abs(last[1]-segment.start)<.0001)last[1]=segment.end;else intervals.push([segment.start,segment.end]);
  }
  const filters=[];let n=0;
  for(const {key,lane,intervals} of entries.values()){
    const g=giftGeometry(width,height,lane),file=`gift-${key}.png`,name='gift'+n++;
    await fs.writeFile(path.join(workDir,file),Buffer.from(icons[key],'base64'));
    const enable=overlayTimeExpression(intervals.map(([start,end])=>[Math.max(0,start-base),end-base]),4);
    filters.push(`null[${name}v];movie=${file},scale=${Math.round(g.icon)}:${Math.round(g.icon)}[${name}i];[${name}v][${name}i]overlay=x=${Math.round(g.x+g.pad)}:y=${Math.round(g.y+(g.h-g.icon)/2)}:eof_action=repeat:enable='${enable}'`);
  }
  return filters.join(',');
}
