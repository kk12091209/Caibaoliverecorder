import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appearanceSetting,backgroundNames,builtin,chatColorNames,emptyAppearance,giftKey,iconNames,maxImageBytes,nameKey,selectedArt} from '../shared/gift-appearance.js';
import {demoGifts,officialGifts,officialIcon} from './official-gifts.js';
import {superChatTier,superChatTiers} from '../shared/gift-layout.js';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export function savedAppearance(store){
  const value=store.setting(appearanceSetting);
  return value?.icons&&typeof value.icons==='object'&&!Array.isArray(value.icons)&&typeof value.background==='string'
    ?value:emptyAppearance();
}

// Run at startup only: an in-flight batch may still be freezing an earlier
// selection after a reset. Persisted jobs already contain their own PNGs.
export function pruneGiftDrafts(store){
  const before=Date.now()-7*86400000;
  if(!store.get('SELECT 1 FROM gift_images WHERE updated<? LIMIT 1',before))return;
  const saved=savedAppearance(store);
  const keep=[saved.background,...Object.values(saved.icons).map(choice=>choice?.art),
    ...Object.values(saved.tiers??{}).map(choice=>choice.background)].filter(Boolean);
  store.run('DELETE FROM gift_images WHERE updated<? AND key NOT IN (SELECT value FROM json_each(?))',
    before,JSON.stringify(keep));
}

// An offline preset has no platform ID yet. Bind it once, never fan it out
// to other IDs sharing that name. Legacy recordings without IDs keep their own key.
const unbound=new WeakMap();
export function bindGiftPreset(store,gift){
  if(!gift.giftId||gift.type==='sc')return;
  if(!unbound.has(store))unbound.set(store,new Set(Object.keys(savedAppearance(store).icons)));
  const key=nameKey(gift);
  if(!unbound.get(store).delete(key))return;
  const value=savedAppearance(store);
  if(!value.icons[key]?.preset)return;
  value.icons[giftKey(gift)]??={name:gift.name,art:value.icons[key].art};
  delete value.icons[key];
  store.setting(appearanceSetting,value);
}

export function giftCatalog(store,preview=false){
  const rows=new Map();
  const add=({icon,...gift})=>{
    const url=icon||store.giftIcons?.resolve?.(gift)||officialIcon(gift);
    rows.set(giftKey(gift),{...gift,iconUrl:url?`/api/gift-icons/${digest(url)}.png`:''});
  };
  const changes=store.giftIcons?.catalog;
  if(preview)return demoGifts.map(g=>{
    const updated=changes?.get(g.giftId||g.name);
    return updated?{...g,iconUrl:`/api/gift-icons/${digest(updated.icon)}.png`}:g;
  });
  for(const row of store.all(`SELECT platform,type,name,gift_id AS giftId,MAX(icon) AS icon FROM gift_events
    WHERE type IN ('gift','guard') GROUP BY platform,type,gift_id,CASE WHEN gift_id='' THEN name END`))add(row);
  for(const row of store.all('SELECT platform,type,name,gift_id AS giftId,icon FROM gift_sources')){
    if(row.giftId===`name:${row.name}`)row.giftId='';
    add(row);
  }
  const knownGuards=new Set([...rows.values()].filter(g=>g.type==='guard').map(nameKey));
  for(const gift of officialGifts){
    if(!rows.has(giftKey(gift))&&!knownGuards.has(nameKey(gift)))rows.set(giftKey(gift),gift);
  }
  for(const gift of changes?.values()??[]){
    if(!knownGuards.has(nameKey(gift)))add(gift);
  }
  return [...rows.values()];
}

export function giftImage(store,key,kind){
  if(!/^[a-f0-9]{64}$/.test(key))return null;
  const row=store.get('SELECT kind,png FROM gift_images WHERE key=?',key);
  if(!row||(kind&&row.kind!==kind)||digest(row.png)!==key)return null;
  return Buffer.from(row.png);
}

// Keep the largest ICO directory entry. A single contiguous entry allows the
// decoder to read multi-resolution icons from a non-seekable pipe.
function singleIcon(bytes){
  const invalid=()=>{throw new Error('请选择有效的 .ico 图标文件。');};
  if(bytes.length<22||bytes.readUInt32LE(0)!==65536)invalid();
  const count=bytes.readUInt16LE(4);
  if(!count||count>256||6+16*count>bytes.length)invalid();
  let best,score=0;
  for(let i=0;i<count;i++){
    const entry=bytes.subarray(6+i*16,22+i*16);
    const start=entry.readUInt32LE(12),length=entry.readUInt32LE(8);
    if(start<6+16*count||length<8||start+length>bytes.length)invalid();
    const size=(entry[0]||256)*(entry[1]||256);
    if(size>score){best={entry,start,length};score=size;}
  }
  const {entry,start,length}=best;
  const icon=Buffer.concat([bytes.subarray(0,6),entry,bytes.subarray(start,start+length)]);
  icon.writeUInt16LE(1,4);icon.writeUInt32LE(22,18);
  return icon;
}

export async function importGiftImage(store,{kind,data}){
  if(typeof data==='string'&&data.length>4*Math.ceil(maxImageBytes/3))throw new Error('请选择 2 MB 以内的文件。');
  let bytes=typeof data==='string'?Buffer.from(data,'base64'):Buffer.alloc(0);
  if(bytes.length>maxImageBytes)throw new Error('请选择 2 MB 以内的文件。');
  if(kind==='icon')bytes=singleIcon(bytes);
  const codec=bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a'?'png':
    bytes[0]===255&&bytes[1]===216&&bytes[2]===255?'mjpeg':
    bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP'?'webp':null;
  if(kind!=='icon'&&(kind!=='background'||!codec))throw new Error('请选择 PNG、JPEG 或 WebP 背景图片。');
  const input=kind==='icon'?['-f','ico']:['-f','image2pipe','-c:v',codec];
  // Decode a single still with a forced codec, no filesystem or network input.
  const filter=kind==='icon'
    ? 'format=rgba,scale=128:128:force_original_aspect_ratio=decrease,pad=128:128:(ow-iw)/2:(oh-ih)/2:color=black@0,format=rgba'
    : "scale='min(960,iw)':'min(960,ih)':force_original_aspect_ratio=decrease,format=gbrap,premultiply=inplace=1,format=rgb24";
  const png=await new Promise((resolve,reject)=>{
    const child=execFile(store.giftIcons.ffmpeg,['-v','error','-xerror','-threads','1','-protocol_whitelist','pipe',
      ...input,'-max_pixels',kind==='icon'?'65536':'16777216','-i','pipe:0','-frames:v','1','-filter_threads','1',
      '-vf',filter+',setsar=1','-c:v','png','-f','image2pipe','pipe:1'],
    {encoding:'buffer',timeout:10000,maxBuffer:6*1024*1024,signal:store.giftIcons.abort.signal},(error,out,stderr)=>{
      if(error||stderr.length||out.length<33)reject(new Error('无法读取图片，请检查文件是否完整、尺寸是否在 1600 万像素以内。'));
      else resolve(out);
    });
    child.stdin.on('error',()=>{});child.stdin.end(bytes);
  });
  const key=digest(png);
  store.run('INSERT OR REPLACE INTO gift_images(key,kind,png,updated) VALUES(?,?,?,?)',key,kind,png,Date.now());
  return {key};
}

export function saveAppearance(store,value){
  const invalid=()=>{throw new Error('礼物样式无效，请重新选择图片。');};
  if(!value?.icons||typeof value.icons!=='object'||Array.isArray(value.icons)||typeof value.background!=='string')invalid();
  const next=emptyAppearance(),existing=savedAppearance(store);
  const valid=(key,kind)=>typeof key==='string'&&(Object.hasOwn(kind==='icon'?iconNames:backgroundNames,key)||giftImage(store,key,kind));
  if(value.background&&!valid(value.background,'background')&&value.background!==existing.background)invalid();
  next.background=value.background;
  function checkedFrame(frame){
    const {zoom,x,y}=frame??{};
    if(![zoom,x,y].every(Number.isFinite)||zoom<50||zoom>300||x<0||x>100||y<0||y>100)invalid();
    return {zoom,x,y};
  }
  if(next.background&&value.frame!==undefined)next.frame=checkedFrame(value.frame);
  if(value.tiers!==undefined){
    if(!value.tiers||typeof value.tiers!=='object'||Array.isArray(value.tiers)||next.background)invalid();
    for(const [key,choice] of Object.entries(value.tiers)){
      if(!superChatTiers.some(t=>String(t.minimum)===key)||!choice||typeof choice!=='object'||Array.isArray(choice))invalid();
      const setting={};
      if(choice.background){
        if(!valid(choice.background,'background')&&choice.background!==existing.tiers?.[key]?.background&&choice.background!==existing.background)invalid();
        setting.background=choice.background;
        if(choice.frame!==undefined)setting.frame=checkedFrame(choice.frame);
      }
      for(const field of Object.keys(chatColorNames)){
        if(choice[field]===undefined)continue;
        if(typeof choice[field]!=='string'||!/^#[0-9a-f]{6}$/i.test(choice[field]))invalid();
        setting[field]=choice[field];
      }
      if(Object.keys(setting).length)(next.tiers??={})[key]=setting;
    }
  }
  for(const [key,choice] of Object.entries(value.icons)){
    if(!/^(bilibili|douyin):(guard|gift):(id|name):.{1,200}$/su.test(key)||typeof choice?.name!=='string'||choice.name.length>200||
      (!valid(choice.art,'icon')&&(!choice.art||choice.art!==existing.icons[key]?.art)))invalid();
    next.icons[key]={name:choice.name,art:choice.art,...(choice.preset===true&&key.includes(':name:')?{preset:true}:{})};
  }
  store.setting(appearanceSetting,next);
  unbound.delete(store);
  return next;
}

// Only copy used artwork into the persisted job. Old jobs without artworkKey
// continue to use their original URL-based snapshots and legacy fallbacks.
export async function freezeGiftArt(store,job,artwork,appearance,{cachedOnly=false}={}){
  job.giftStyle.appearanceVersion=2;
  const icons={},pending=[],cache=new Map();
  function freeze(key,kind){
    if(!key)return false;
    if(!cache.has(key))cache.set(key,builtin(key)||giftImage(store,key,kind)?.toString('base64'));
    if(!cache.get(key))return false;
    icons[key]=cache.get(key);
    return true;
  }
  if(job.giftStyle.outlineSuperChats&&freeze(appearance.background,'background')){
    job.giftStyle.backgroundKey=appearance.background;
    if(appearance.frame)job.giftStyle.backgroundFrame={...appearance.frame};
  }
  if(appearance.tiers&&job.giftStyle.outlineSuperChats){
    const used=new Set(job.gifts.filter(g=>g.type==='sc').map(g=>superChatTier(g).minimum));
    for(const tier of used){
      const selected=appearance.tiers[tier];
      if(!selected)continue;
      const choice=structuredClone(selected);
      if(!freeze(choice.background,'background')){delete choice.background;delete choice.frame;}
      (job.giftStyle.tiers??={})[tier]=choice;
    }
  }
  for(const gift of artwork){
    const key=selectedArt(appearance,gift);
    if(freeze(key,'icon'))gift.artworkKey=key;
    else pending.push(gift);
  }
  const official=(cachedOnly ? store.giftIcons?.cachedSnapshot?.(pending) : await store.giftIcons?.snapshot(pending))||{};
  for(const gift of pending)if(!gift.icon||!official[digest(gift.icon)])gift.noArtwork=true;
  job.giftIcons={...official,...icons};
}
