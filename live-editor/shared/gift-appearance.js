import {library} from './gift-library.js';
import {landscapes} from './gift-landscapes.js';

export const appearanceSetting='gift-appearance';
export const emptyAppearance=()=>({icons:{},background:''});
export const iconNames={flower:'小花花',beer:'啤酒',rocket:'火箭',heart:'爱心',star:'星星',box:'礼盒',
  captain:'舰长',admiral:'提督',governor:'总督'};
export const backgroundNames={mist:'雾岭',bay:'晴湾',sea:'碧海',honey:'流金',maple:'枫林',rose:'蔷薇',plum:'梅影',dusk:'落霞',sky:'星夜'};
export const chatColorNames={nickname:'昵称',price:'金额',body:'正文'};
export const chatChoice=(appearance,tier)=>appearance?.tiers?.[tier]??
  (appearance?.background?{background:appearance.background,frame:appearance.frame}:{});
export const shade=.56;
export const centeredFrame=Object.freeze({zoom:100,x:50,y:50});
export const frameMatte='#263446';

// Offsets are fractions of the available travel, not screen pixels. The same
// framing works on different resolutions and on single- and multi-line cards.
export function backgroundFrame(width,height,iw,ih,frame=centeredFrame){
  const scale=Math.max(width/iw,height/ih)*frame.zoom/100;
  function axis(size,source,position){
    const scaled=Math.max(1,Math.round(source*scale));
    const travel=size-scaled;
    const offset=Math.round(travel*position/100);
    const crop=Math.max(1,Math.min(source,Math.round(size/scale)));
    return {scaled,travel,offset,crop,start:Math.round((source-crop)*position/100),
      visible:Math.min(size,scaled),pad:Math.max(0,offset)};
  }
  return {x:axis(width,iw,frame.x),y:axis(height,ih,frame.y)};
}
export const maxImageBytes=2*1024*1024;
export const giftKey=g=>`${g.platform}:${g.type}:${g.giftId?'id:'+g.giftId:'name:'+g.name}`;
export const nameKey=g=>giftKey({...g,giftId:''});
export function configuredGifts(appearance){
  return Object.entries(appearance?.icons??{}).map(([key,{name,preset}])=>{
    const [platform,type,source,...id]=key.split(':');
    return {platform,type,name,preset,giftId:source==='id'?id.join(':'):''};
  });
}
export const selectedArt=(appearance,g)=>appearance?.icons?.[giftKey(g)]?.art;
export const builtin=key=>Object.hasOwn(library,key)?library[key]:Object.hasOwn(landscapes,key)?landscapes[key]:null;
export const imageUrl=key=>builtin(key)?'data:image/png;base64,'+builtin(key):
  /^[a-f0-9]{64}$/.test(key)?`/api/gift-images/${key}.png`:'';
