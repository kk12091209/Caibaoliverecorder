import { DESKTOP_USER_AGENT, parsePlatformJson } from './platform-http.js';

export class BilibiliRoomResolver {
  constructor({request=fetch,credentials}={}){this.request=request;this.credentials=credentials;}
  query(route,signal){
    return this.requestJson('https://api.live.bilibili.com/'+route,signal,this.credentials?.get('bilibili'));
  }
  async requestJson(url,signal,cookie){
    const response=await this.request(url,{signal,redirect:'error',headers:{'User-Agent':DESKTOP_USER_AGENT,Referer:'https://live.bilibili.com/',...(cookie?{Cookie:cookie}:{})}});
    if(!response.ok){await response.body?.cancel();throw new Error('B 站暂时无法查询，请稍后重试。');}
    const chunks=[];let size=0;
    for await(const chunk of response.body||[]){size+=chunk.length;if(size>1024*1024){await response.body?.cancel().catch(()=>{});throw new Error('B 站返回的房间信息过大。');}chunks.push(chunk);}
    try{return parsePlatformJson(Buffer.concat(chunks).toString('utf8'));}catch{throw new Error('B 站暂时未返回房间信息。');}
  }
  async verifyCookie({cookie=this.credentials?.get('bilibili'),signal=AbortSignal.timeout(8000)}={}){
    const result=await this.requestJson('https://api.bilibili.com/x/web-interface/nav',signal,cookie);
    if(result?.code===-101&&result.data?.isLogin===false)return false;
    if(result?.code===0&&result.data?.isLogin===true)return true;
    throw new Error('B 站暂时无法确认登录状态。');
  }
  async room(id,{signal=AbortSignal.timeout(10000)}={}){
    if(!/^\d{1,20}$/.test(id)||BigInt(id)>2147483647n||BigInt(id)===0n)return null;
    const result=await this.query('room/v1/Room/get_info?room_id='+id,signal);
    if(result.code===1&&/未找到|不存在/.test(result.message))return null;
    const info=result.data;
    if(result.code!==0||!Number.isInteger(info?.room_id)||info.room_id<=0||info.room_id>2147483647||!(info.uid>0))throw new Error('B 站暂时无法查询，请稍后重试。');
    let name='';
    try{const anchor=await this.query('live_user/v1/UserInfo/get_anchor_in_room?roomid='+info.room_id,signal);if(anchor.code===0&&typeof anchor.data?.info?.uname==='string')name=anchor.data.info.uname;}catch{ /* The confirmed room remains selectable when its nickname lookup fails. */ }
    return {roomId:info.room_id,uid:String(info.uid),name:name||`直播间 ${info.room_id}`,title:String(info.title||''),streaming:info.live_status===1};
  }
}

function shareLink(value) {
  const text = String(value).trim();
  return text.match(/https?:\/\/[^\s<>]+/)?.[0]||text;
}

export function isBilibiliLink(value) {
  try {
    const url = new URL(shareLink(value));
    return ['https:', 'http:'].includes(url.protocol) &&
      ['live.bilibili.com', 'b23.tv'].includes(url.hostname);
  } catch { return false; }
}

export function roomNumber(value){
  const text=String(value).trim(); if(/^\d+$/.test(text)&&Number(text)>0)return Number(text);
  let url;try{url=new URL(text);}catch{throw new Error('请输入 B 站直播间链接或房间号。');}
  if(url.hostname!=='live.bilibili.com')throw new Error('请使用 B 站直播间链接。');
  const id=url.pathname.match(/^\/(?:blanc\/)?(\d+)/)?.[1];if(!id||Number(id)<=0)throw new Error('链接中没有有效的直播间号。');return Number(id);
}

export async function resolveBilibiliRoom(value,signal){
  const link = shareLink(value);
  if(/^\d+$/.test(link))return roomNumber(link);
  let url;try{url=new URL(link);}catch{throw new Error('请输入 B 站直播链接或房间号。');}
  for(let attempt=0;attempt<5;attempt++){
    if(url.hostname==='live.bilibili.com')return roomNumber(url.href);
    if(url.hostname!=='b23.tv'||!['https:','http:'].includes(url.protocol)||url.port)throw new Error('请使用 B 站直播链接或 b23.tv 分享链接。');
    const response=await fetch(url,{redirect:'manual',headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.any([signal,AbortSignal.timeout(12000)])});
    const next=response.headers.get('location');await response.body?.cancel();
    if(!next)throw new Error('分享链接未返回直播间，请改用 live.bilibili.com 的完整链接。');
    url=new URL(next,url);
  }
  throw new Error('分享链接跳转次数过多，请使用完整直播间链接。');
}
