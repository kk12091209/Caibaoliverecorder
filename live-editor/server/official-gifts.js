import {createHash} from 'node:crypto';
import {gifts,urls} from './official-gift-index.js';

export const giftIconKey=url=>createHash('sha256').update(url).digest('hex');
export const officialUrls=new Map(urls.map(url=>[giftIconKey(url),url]));
const byId=new Map(),byName=new Map();
export const officialGifts=gifts.map(([giftId,name,index])=>{
  const type=giftId?'gift':'guard',icon=urls[index],key=type+':'+name;
  if(giftId)byId.set(giftId,icon);
  // A name alone cannot distinguish different editions with different artwork.
  byName.set(key,byName.has(key)&&byName.get(key)!==icon?'':icon);
  return {platform:'bilibili',type,giftId,name,iconUrl:`/api/gift-icons/${giftIconKey(icon)}.png`};
});
export function officialIcon(gift){
  if(gift.platform!=='bilibili'||gift.type==='sc')return '';
  return (gift.type==='gift'&&gift.giftId?byId.get(String(gift.giftId)):byName.get(gift.type+':'+gift.name))||'';
}
export const demoGifts=officialGifts.filter(g=>['1','31164','31212'].includes(g.giftId)||g.name==='舰长');
export const officialById=new Map(officialGifts.map(g=>[g.giftId||g.name,g]));
