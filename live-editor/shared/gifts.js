import { ui } from './ui-copy.js';
export const GIFT_SETTING='gift-style';
export const GIFT_LAYOUT_VERSION = 2;
export const GIFT_CORNERS = Object.freeze(['top-left','top-right','bottom-left','bottom-right']);
export const DEFAULT_GIFT_STYLE=Object.freeze({
  preview:false, export:false, scPreview:false, scExport:false, minBilibili:0, minDouyin:0, minSuperChat:0, currency:'CNY',
  giftCorner:'bottom-right', scCorner:'bottom-right', giftHeight:12, scHeight:100, textScale:100, guardPosition:'gifts',
});
const percentage = height => Number.isInteger(height) && height >= 1 && height <= 100;
export function validateGiftStyle(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!Object.hasOwn(DEFAULT_GIFT_STYLE,k))||
    typeof value.preview!=='boolean'||typeof value.export!=='boolean'||
    value.currency!==undefined&&value.currency!=='CNY'||
    !['minBilibili','minDouyin','minSuperChat'].every(k => !(k in value) && k==='minSuperChat' ||
      Number.isFinite(value[k]) && value[k]>=0 && value[k]<=1000000000) ||
    ['scPreview','scExport'].some(k=>k in value&&typeof value[k]!=='boolean') ||
    ['giftCorner','scCorner'].some(k=>k in value&&!GIFT_CORNERS.includes(value[k])) ||
    ['giftHeight','scHeight'].some(k=>k in value&&!percentage(value[k])) ||
    'textScale' in value&&(!Number.isInteger(value.textScale)||value.textScale<80||value.textScale>135) ||
    'guardPosition' in value&&!['gifts','top-center'].includes(value.guardPosition))throw new Error(ui.gifts.礼物筛选无效);
  // Earlier local settings used Douyin coins. Preserve the same threshold value.
  return {...DEFAULT_GIFT_STYLE, giftCorner:'top-right', scCorner:'top-right',
    minSuperChat:value.minBilibili, scPreview:value.preview, ...value,
    minDouyin:value.currency===undefined?value.minDouyin/10:value.minDouyin,currency:'CNY'};
}
export function normalizedGiftStyle(value){try{return validateGiftStyle(value);}catch{return {...DEFAULT_GIFT_STYLE};}}
export const savedGiftStyle=store=>normalizedGiftStyle(store.setting(GIFT_SETTING));
export const giftYuan=gift=>gift.totalPrice===null||!Number.isFinite(gift.totalPrice)?null:gift.platform==='douyin'?gift.totalPrice/10:gift.totalPrice;
export function giftPrice(gift){
  const yuan=giftYuan(gift);if(yuan===null)return ui.gifts.金额未知;
  return `¥${Number(yuan.toFixed(3))}`;
}
export const giftDescription=gift=>`${gift.user} · ${gift.name} × ${gift.count} · ${giftPrice(gift)}`;
export const GIFT_SECONDS=5;
export function giftGeometry(width,height,lane=0){
  const scale=height/720,w=Math.min(width*.85,410*scale),h=64*scale,margin=16*scale;
  return {x:width-margin-w,y:margin+lane*(h+8*scale),w,h,size:19*scale,icon:42*scale,pad:10*scale};
}
