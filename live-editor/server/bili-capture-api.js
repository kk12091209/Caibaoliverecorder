import { createHash, randomUUID } from 'node:crypto';
import { BilibiliRoomResolver } from './bilibili-room.js';
import { validId } from './bilibili-config.js';
import { DESKTOP_USER_AGENT } from './platform-http.js';
import { biliMediaUrl, biliPlaylistUrl } from './bilibili-hls-bridge.js';
import { openFlv } from './recording-input.js';
import { openHlsRecording } from './hls-recording.js';

// Same request fields and ordering as Api/Http/{HttpApiClient,Wbi}. Use the
// platform-provided nav response, including for an anonymous viewer.
const order = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13];
function imageId(url) {
  return /\/([a-fA-F0-9]{32})\.\w+(?:\?.*)?$/.exec(url)?.[1] ?? '';
}
const unavailable = () => Error('B 站暂未提供可确认的直播信息。');
const list = value => Array.isArray(value) ? value : [];

// One nav response can serve all rooms. A cancelled room leaves immediately
// without cancelling another room's request for the same account.
async function awaitNav(promise,signal) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers();
  const abort = ()=>stopped.reject(signal.reason);
  signal.addEventListener('abort',abort,{once:true});
  try { return await Promise.race([promise,stopped.promise]); }
  finally { signal.removeEventListener('abort',abort); }
}

export function captureRoutes(play, validate = biliMediaUrl) {
  if (play?.encrypted && !play.pwd_verified || play?.live_status !== 1) return [];
  const routes = new Map();
  for (const stream of list(play.playurl_info?.playurl?.stream)) {
    for (const format of list(stream?.format)) {
      const hls = stream.protocol_name === 'http_hls' && ['ts','fmp4'].includes(format?.format_name);
      if (!hls && !(stream.protocol_name === 'http_stream' && format?.format_name === 'flv')) continue;
      for (const item of list(format.codec)) {
        if (item?.codec_name !== 'avc' || !validId(item.current_qn) || typeof item.base_url!=='string' || !item.base_url.startsWith('/')) continue;
        for (const info of list(item.url_info)) {
          if (!info?.host || typeof info.host !== 'string') continue;
          const url = validate(info.host + item.base_url + (info.extra || ''));
          if (!url || hls && !/\.m3u8$/i.test(new URL(url).pathname)) continue;
          const key = format.format_name + ':' + new URL(url).origin;
          const priority = [10000,400,250,150,80].indexOf(item.current_qn);
          const rank = (hls ? 10 : 0) + (priority < 0 ? 5 : priority);
          if (!routes.has(url)) routes.set(url,{url,key,hls,rank,quality:item.current_qn});
        }
      }
    }
  }
  return [...routes.values()].sort((a,b)=>a.rank-b.rank).slice(0,32);
}

export class BiliCaptureApi {
  #cookie = '';
  #nav;
  #session = new AbortController();
  #anonymous = randomUUID().toUpperCase() + String(Date.now()).slice(-5) + 'infoc';

  constructor({request=fetch, ffmpeg}={}) {
    this.ffmpeg = ffmpeg;
    this.request = request;
    this.resolver = new BilibiliRoomResolver({request});
  }

  setCookie(value) {
    if (typeof value !== 'string' || value.length > 64*1024 || /[\r\n\0]/.test(value)) throw unavailable();
    if (value === this.#cookie) return false;
    this.close();
    this.#session = new AbortController();
    this.#cookie = value;
    return true;
  }

  close() {
    this.#session.abort();
    this.#cookie = '';
    this.#nav = null;
  }

  async #navigation(cookie) {
    const nav = await this.resolver.requestJson('https://api.bilibili.com/x/web-interface/nav',
      AbortSignal.any([this.#session.signal,AbortSignal.timeout(8000)]), cookie);
    const images = nav?.data?.wbi_img;
    const ids = imageId(images?.img_url) + imageId(images?.sub_url);
    if (ids.length !== 64) throw unavailable();
    const uid = nav.data.isLogin && Number.isSafeInteger(nav.data.mid) && nav.data.mid>0 ? nav.data.mid : 0;
    return {key:order.map(index=>ids[index]).join(''), uid};
  }

  async query(method, fields, signal) {
    signal.throwIfAborted();
    const cookie = this.#cookie || 'buvid3=' + this.#anonymous;
    if (!this.#nav || this.#nav.until <= Date.now()) {
      const promise = this.#navigation(cookie);
      this.#nav = {promise, until:Date.now()+30*60*1000};
      promise.catch(()=>{ if (this.#nav?.promise === promise) this.#nav = null; });
    }
    const nav = this.#nav;
    const {key,uid} = await awaitNav(nav.promise,signal);
    signal.throwIfAborted();
    if (nav !== this.#nav) throw unavailable();
    const params = new URLSearchParams({...fields, web_location:'444.8', wts:Math.floor(Date.now()/1000)});
    params.sort();
    params.set('w_rid', createHash('md5').update(params.toString()+key).digest('hex'));
    const result = await this.resolver.requestJson('https://api.live.bilibili.com/xlive/web-room/' + method + '?' + params,
      AbortSignal.any([signal,this.#session.signal,AbortSignal.timeout(8000)]),cookie);
    if (nav !== this.#nav) throw unavailable();
    if (result?.code !== 0 || !result.data) {
      if (result?.code === -403) this.#nav = null;
      throw unavailable();
    }
    return {data:result.data,uid};
  }

  async room(id, signal) {
    const {data} = await this.query('v1/index/getInfoByRoom',{room_id:id},signal);
    const info = data.room_info;
    if (!validId(info?.room_id) || !/^[1-9]\d{0,19}$/.test(info.uid) ||
        ![0,1,2].includes(info.live_status) || info.room_id !== id && info.short_id !== id) throw unavailable();
    return {roomId:info.room_id, shortId:validId(info.short_id)?info.short_id:0, uid:String(info.uid),
      name:String(data.anchor_info?.base_info?.uname || '直播间 '+info.room_id).slice(0,100),
      title:String(info.title||'').slice(0,300), streaming:info.live_status===1,
      started:String(info.live_start_time||'')};
  }

  async routes(roomId, signal) {
    const {data} = await this.query('v2/index/getRoomPlayInfo',{room_id:roomId, no_playurl:0, mask:1, qn:10000,
      platform:'web', protocol:'0,1', format:'0,1,2', codec:'0,1,2', dolby:5, panorama:1, hdr_type:'0,1'}, signal);
    if (data.room_id && data.room_id !== roomId) throw unavailable();
    return captureRoutes(data);
  }

  async chat(roomId, signal) {
    const {data,uid} = await this.query('v1/index/getDanmuInfo',{id:roomId,type:0},signal);
    const servers = list(data.host_list).filter(h=>typeof h?.host==='string' &&
      /^[\w.-]+\.bilibili\.com$/i.test(h.host) && [443,2245].includes(h.wss_port))
      .map(h=>'wss://'+h.host+':'+h.wss_port+'/sub');
    if (!servers.length || typeof data.token !== 'string' || !data.token) throw unavailable();
    const buvid = /(?:^|;\s*)buvid3=([^;]+)/.exec(this.#cookie)?.[1] ?? this.#anonymous;
    return {servers,auth:{uid,roomid:roomId,protover:3,buvid,platform:'web',type:2,key:data.token}};
  }

  // Credentials are restricted to the two API origins. Even redirects from
  // a trusted media origin cannot inherit a viewer cookie or target localhost.
  async open(roomId, route, signal) {
    const url = route.hls ? biliPlaylistUrl(route.url) : biliMediaUrl(route.url);
    if (!url) throw unavailable();
    const headers = {'User-Agent':DESKTOP_USER_AGENT,Referer:'https://live.bilibili.com/'+roomId};
    if (!route.hls) return openFlv(url,{request:this.request,streamRedirect:biliMediaUrl},headers,signal);
    return openHlsRecording({url,headers,request:this.request,signal,ffmpeg:this.ffmpeg,
      validateUrl:biliPlaylistUrl,validateRedirect:biliMediaUrl,validateResource:biliMediaUrl});
  }
}
