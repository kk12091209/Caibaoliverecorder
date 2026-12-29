import { randomBytes } from 'node:crypto';
import {isPublicMediaIp} from './public-media-ip.js';
import { signRoomQuery } from './douyin-signing.js';
import { DOUYIN_NUMBERED_VIDEO_LAYOUT, DOUYIN_NUMBERED_VIDEO_SCENE, DOUYIN_NUMBERED_VIDEO_VERSION, DOUYIN_VIDEO_LINKMIC_SCENE, parsePlatformJson } from './linkmic-sei.js';
import { labelText } from '../shared/linkmic-labels.js';
import { archivedRadioCapacity, RADIO_SCENE, validRadioLayoutId } from '../shared/radio-layout.js';
import { avatarUrl } from './linkmic-avatars.js';
import { douyinCameraLayout } from './recording-layout.js';

export const DOUYIN_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const roomHosts = new Set(['live.douyin.com','douyin.com','www.douyin.com','v.douyin.com','m.douyin.com','webcast.amemv.com']);
const streamHosts = ['.douyincdn.com','.douyinliving.com','.bytecdntp.com','.douyinvod.com','.bytecdn.cn','.snssdk.com','.douyin.com'];
function safeDouyinLink(url) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !roomHosts.has(url.hostname)) throw new Error('请使用抖音直播间链接。');
  return url;
}
export function isDouyinLink(input) {
  const link = String(input).match(/https?:\/\/[^\s<>]+/)?.[0] || '';
  try { return roomHosts.has(new URL(link).hostname); } catch { return false; }
}
export async function readBoundedResponse(response, maxBytes = 8 * 1024 * 1024) {
  if (!response.ok) { await response.body?.cancel(); throw new Error(`抖音请求失败：${response.status}`); }
  const chunks = []; let size = 0;
  for await (const chunk of response.body || []) {
    size += chunk.length;
    if (size > maxBytes) { await response.body?.cancel().catch(() => {}); throw new Error('抖音响应数据过大。'); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
const validShareId=value=>typeof value==='string'&&/^[1-9]\d{0,19}$/.test(value);
function radioParticipants(result,roomId,anchorId,expectedLayout,scene) {
  const data=result?.data,layout=data?.linker_base_info;
  const layoutId=layout?.ui_layout,capacity=layout?.MaxMemberCount;
  if(result?.status_code!==0||String(data?.room_id)!==roomId||layout?.scene!==scene||!validRadioLayoutId(layoutId)||
    (expectedLayout===undefined?scene!==RADIO_SCENE||!archivedRadioCapacity(layoutId):layoutId!==expectedLayout)||
    !Number.isSafeInteger(capacity)||capacity<2||
    data.has_more!==false||!Array.isArray(data.user)||data.user.length>capacity||data.total_count!==data.user.length||
    !Array.isArray(data.positions)||data.positions.length!==capacity)return null;
  const locked=data.locked_positions??[];
  if(!Array.isArray(locked)||locked.some(position=>!Number.isSafeInteger(position)||position<0||position>=capacity))return null;
  const lockedSeats=new Set(locked);
  // A confirmed locked empty position does not change any occupied identity.
  // Keep checking the position itself and reject an occupant at a locked seat.
  for(const seat of data.positions){
    if(!seat||!Number.isSafeInteger(seat.position)||seat.position<0||seat.position>=capacity||
      seat.client_ui_position!==seat.position)return null;
    if(!lockedSeats.has(seat.position)&&(seat.status!==0||seat.is_masked!==false||seat.position_type!==0||
      (seat.hide_status!==0&&!(seat.position===0&&seat.hide_status===2))))return null;
  }
  const seats=new Set(data.positions.map(seat=>seat.position));
  if(seats.size!==capacity)return null;
  const participants=[],seenIds=new Set(),seenLinks=new Set();
  for(const entry of data.user) {
    const id=String(entry?.user?.id_str||''),linkId=entry?.linkmic_id_str,position=entry?.user_position;
    if(!validShareId(id)||typeof linkId!=='string'||!/^\w[\w-]{0,99}$/.test(linkId)||
      lockedSeats.has(position)||!seats.delete(position)||seenIds.has(id)||seenLinks.has(linkId)||
      entry.link_status!==2||(entry.link_type!=null&&entry.link_type!==2)||entry.role_type===1&&id!==anchorId)return null;
    seenIds.add(id);seenLinks.add(linkId);
    participants.push({position,id,linkId,name:labelText(entry.user.nickname),avatarUrl:avatarUrl(entry.user),
      ...(id===anchorId?{owner:true}:{}),...(position===0?{host:true}:{}),
      ...([0,1].includes(entry.silence_status)?{muted:entry.silence_status===1}:{})});
  }
  participants.sort((a,b)=>a.position-b.position);
  return {channel:roomId,layoutId,seatCount:capacity-1,participants,...(scene===RADIO_SCENE?{}:{scene})};
}
function reflowRoom(html,url) {
  const roomId=url.hostname==='webcast.amemv.com'&&/^\/douyin\/webcast\/reflow\/([1-9]\d{0,19})\/?$/.exec(url.pathname)?.[1];
  if(!roomId)return '';
  // Mobile shares embed the requested room in React Flight data. Parse only
  // JSON, never run page scripts or take a room from a recommendation.
  const chunks=[];
  for(const match of html.matchAll(/<script\b[^>]*>\s*self\.__rsc_f\.push\((\[[\s\S]*?\])\)\s*;?\s*<\/script>/gi)) {
    if(chunks.length>=128)return '';
    try{const value=JSON.parse(match[1]);if(value[0]===1&&typeof value[1]==='string')chunks.push(value[1]);}catch{}
  }
  let found=null;
  for(let i=0;i<chunks.length;i++)for(const start of chunks[i].matchAll(/(?:^|\n)[\da-f]+:(?=\[)/gi)) {
    // Flight text records are length-delimited and need not end in a newline.
    // A new script chunk can begin the model record immediately after one.
    let line=chunks[i].slice(start.index+start[0].length);
    for(let j=i+1;!line.includes('\n')&&j<chunks.length;j++)line+=chunks[j];
    line=line.split('\n',1)[0];
    try {
      const node=JSON.parse(line),props=node?.[3],room=props?.data?.room;
      if(node?.[0]!=='$'||props.hasError!==false||props.id!==roomId||room?.idStr!==roomId)continue;
      const webRid=room.owner?.webRid;
      if(!validShareId(webRid)||!Array.isArray(room.owner?.ownRoom?.roomIdsStr)||!room.owner.ownRoom.roomIdsStr.includes(roomId))continue;
      if(found&&(found.owner.webRid!==webRid||found.owner.idStr!==room.owner.idStr||found.status!==room.status))return null;
      found=room;
    }catch{}
  }
  return found;
}
function isLiveRoomQueryPage(url) {
  if (url.hostname === 'live.douyin.com') return url.pathname === '/' || url.pathname.startsWith('/categorynew/');
  if (!['www.douyin.com', 'douyin.com'].includes(url.hostname)) return false;
  const type = url.searchParams.get('type');
  if (url.pathname.startsWith('/search/')) return type === 'live';
  // A live overlay opened from a profile's search results keeps the search
  // page in the address bar, even though it has selected an explicit room.
  return ['general', 'live'].includes(type) && /^\/user\/[A-Za-z0-9_.-]{8,160}\/search\/[^/]+\/?$/.test(url.pathname);
}
export async function resolveDouyinLink(input, { request = fetch, signal } = {}) {
  const link = String(input).match(/https?:\/\/[^\s<>]+/)?.[0]?.replace(/[，。；！）】]+$/u, '');
  if (!link) throw new Error('请粘贴抖音直播间链接。');
  let url = safeDouyinLink(new URL(link));
  for (let attempt = 0; attempt < 6; attempt++) {
    const match = url.hostname === 'live.douyin.com' && /^\/(\d{1,20})\/?$/.exec(url.pathname);
    if (match) return { platform: 'douyin', webRid: match[1], key: 'douyin:' + match[1], url: 'https://live.douyin.com/' + match[1] };
    if(isLiveRoomQueryPage(url)&&url.searchParams.has('live_web_rid')){
      const values=url.searchParams.getAll('live_web_rid');
      if(values.length!==1||!/^\d{1,20}$/.test(values[0]))throw new Error('抖音房间编号无效。');
      return {platform:'douyin',webRid:values[0],key:'douyin:'+values[0],url:'https://live.douyin.com/'+values[0]};
    }
    const response = await request(url, { redirect: 'manual', signal: signal || AbortSignal.timeout(12000), headers: { 'User-Agent': DOUYIN_USER_AGENT } });
    const next = response.headers.get('location');
    if (next) { await response.body?.cancel(); url = safeDouyinLink(new URL(next, url)); continue; }
    const html = await readBoundedResponse(response);
    const sharedRoom=reflowRoom(html,url);
    if(sharedRoom){
      const descriptor=await resolveDouyinLink('https://live.douyin.com/'+sharedRoom.owner.webRid,{request,signal});
      if(sharedRoom.liveTypeAudio===true&&validShareId(sharedRoom.owner.idStr)){
        descriptor.radioShare={roomId:sharedRoom.idStr,ownerId:sharedRoom.owner.idStr};
      }
      return descriptor;
    }
    // A page can contain recommended rooms. Only an explicit canonical live
    // link identifies the shared room; never pick the first recommendation.
    const canonical=html.match(/<link\b[^>]*rel=["']canonical["'][^>]*href=["'](https:\/\/live\.douyin\.com\/\d{1,20})\/?["']/i)?.[1];
    if(canonical)return resolveDouyinLink(canonical,{request,signal});
    throw new Error('未找到直播间，请使用 live.douyin.com 的直播链接。');
  }
  throw new Error('分享链接跳转过多，请使用完整直播链接。');
}
export function safeStreamUrl(input) {
  // Some official origin CDN endpoints support HTTP only. No account cookie is
  // sent to media hosts; host/redirect validation still applies to every hop.
  try { const url = new URL(input); return ['http:','https:'].includes(url.protocol) && !url.port && !url.username && !url.password &&
    streamHosts.some(host => url.hostname.endsWith(host)) ? url.href : ''; } catch { return ''; }
}
export function safeStreamRedirect(input,origin) {
  // Public literal IPs are accepted only in a redirect chain rooted at a
  // validated platform CDN. Never accept local/special IPs or send cookies.
  if(!safeStreamUrl(origin))return '';
  try {
    const url=new URL(input,origin),known=safeStreamUrl(url.href);if(known)return known;
    if(!['http:','https:'].includes(url.protocol)||url.port||url.username||url.password)return '';
    return isPublicMediaIp(url.hostname)?url.href:'';
  }catch{return '';}
}
// A platform CDN can redirect an HLS playlist to a public IP. Relative
// resources on that same origin inherit the verified redirect. A playlist
// can never nominate another literal IP on its own.
export function safeDouyinHlsResource(input, parent, root) {
  const known = safeStreamUrl(input);
  if (known) return known;
  const redirected = safeStreamRedirect(input, root);
  if (!redirected) return '';
  try { return new URL(redirected).origin === new URL(parent).origin ? redirected : ''; }
  catch { return ''; }
}

const qualityRanks = { origin:100, uhd:90, full_hd1:80, hd:80, hd1:60, sd:50, sd2:40, sd1:20, ld:20, md:10 };
function parseStreamObject(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

export function douyinStreamCandidates(stream,{radio=false}={}) {
  if (!stream) return [];
  const candidates = [], incompatible = new Set();
  function add(protocol, input, quality, parameters = {}, cameraLayout) {
    const audioOnly=/^ao$|audio.?only/i.test(quality);
    if (typeof input !== 'string' || (audioOnly&&!radio)) return;
    const url = safeStreamUrl(input);
    if (!url) return;
    const video = parameters.VCodec || parameters.vcodec || parameters.v_codec || parameters.codec || '';
    const audio = parameters.ACodec || parameters.acodec || parameters.a_codec || '';
    // A legacy map sometimes repeats a URL whose SDK description identifies
    // an unsupported codec. Exclude that URL from every alias.
    if (/h\.?265|hevc|bytevc1|av01|av1|vp9/i.test(quality + ' ' + video) || /opus|ac-?3|mp3/i.test(audio)) {
      incompatible.add(url);
      return;
    }
    candidates.push({ protocol, url, quality, ...(radio?{radio:true}:{}), ...(audioOnly?{audioOnly:true}:{}), priority:qualityRanks[quality.toLowerCase()] ?? 10,
      bitrate:Number(parameters.vbitrate) || 0, ...(cameraLayout ? {cameraLayout} : {}) });
  }
  function readSdk(pull, cameraLayout) {
    const data = parseStreamObject(pull?.stream_data)?.data;
    for (const [quality, entry] of Object.entries(data || {})) {
      for (const variant of [entry?.main, entry?.backup]) {
        if (!variant) continue;
        const parameters = parseStreamObject(variant.sdk_params || {});
        if (!parameters) continue;
        add('flv', variant.flv, quality, parameters, cameraLayout);
        add('hls', variant.hls, quality, parameters, cameraLayout);
      }
    }
  }

  for (const pull of Object.values(stream.pull_datas || {}).slice(0, 16)) {
    const layout = douyinCameraLayout(pull?.extension);
    if (layout) readSdk(pull, layout);
  }
  readSdk(stream.live_core_sdk_data?.pull_data);
  for (const [quality, url] of Object.entries(stream.flv_pull_url || {})) {
    add('flv', url, quality, parseStreamObject(stream.flv_pull_url_params?.[quality]) || {});
  }
  for (const [quality, url] of Object.entries(stream.hls_pull_url_map || {})) add('hls', url, quality);
  add('hls', stream.hls_pull_url, 'default', parseStreamObject(stream.hls_pull_url_params) || {});

  // Keep the existing independent-camera FLV and mixed FLV preferences.
  // Carry the exact crop on each candidate when switching CDNs or protocols.
  candidates.sort((a, b) => Number(!!a.audioOnly) - Number(!!b.audioOnly)
    || Number(a.protocol === 'hls') - Number(b.protocol === 'hls')
    || Number(Boolean(b.cameraLayout)) - Number(Boolean(a.cameraLayout))
    || b.priority - a.priority || b.bitrate - a.bitrate);
  const seen = new Set(incompatible);
  return candidates.filter(candidate => {
    if (seen.has(candidate.url)) return false;
    seen.add(candidate.url);
    return true;
  });
}

export class DouyinResolver {
  constructor({ request = fetch, now = Date.now, credentials } = {}) { this.request = request; this.now = now; this.credentials=credentials;this.visitor = null; this.refreshing = null;this.endedRadioShares=new Map(); }
  async verifyCookie({cookie=this.credentials?.get('douyin'),signal=AbortSignal.timeout(8000)}={}){
    const query=new URLSearchParams({room_id:'0',aid:'6383',app_name:'douyin_web',live_id:'1',device_platform:'web'});
    const response=await this.request('https://live.douyin.com/webcast/user/me/?'+query,{
      signal,redirect:'error',headers:{'User-Agent':DOUYIN_USER_AGENT,Referer:'https://live.douyin.com/',Cookie:cookie},
    });
    const result=parsePlatformJson(await readBoundedResponse(response,64*1024));
    if(result?.status_code===20003&&result.data?.message==="User doesn't login")return false;
    if(result?.status_code===0&&/^[1-9]\d{0,19}$/.test(String(result.data?.id_str||result.data?.id||'')))return true;
    throw new Error('抖音暂时无法确认登录状态。');
  }
  async cookie(signal) {
    const saved=this.credentials?.get('douyin')||'';
    const hasVisitor=/(?:^|;\s*)ttwid=[^;]+/.test(saved);
    // Multiple rooms share the same refresh. Cancelling one lookup must
    // not cancel the network request that other rooms are waiting for.
    signal?.throwIfAborted();
    const visitor=hasVisitor?null:await this.visitorCookie();
    signal?.throwIfAborted();
    // Re-read after async visitor bootstrap: a removed/replaced login must not
    // be reintroduced by an older in-flight request.
    const current=this.credentials?.get('douyin')||'';
    if(!current){this.accountCookie='';this.accountId='';return visitor||this.visitorCookie();}
    if(current!==saved)return this.cookie(signal);
    if(this.accountCookie!==current){this.accountCookie=current;this.accountId=(randomBytes(8).readBigUInt64BE()&9223372036854775807n).toString();}
    const parts=new Map((visitor?.cookie||'').split(';').filter(Boolean).map(p=>{const at=p.indexOf('=');return [p.slice(0,at).trim(),p.slice(at+1)];}));
    for(const part of current.split(';')){const at=part.indexOf('=');parts.set(part.slice(0,at).trim(),part.slice(at+1));}
    return {cookie:[...parts].map(([k,v])=>`${k}=${v}`).join('; '),userUniqueId:this.accountId};
  }
  async visitorCookie() {
    if (this.visitor && this.visitor.expires > this.now()) return this.visitor;
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const response = await this.request('https://live.douyin.com/', { signal:AbortSignal.timeout(15000), redirect:'error', headers: { 'User-Agent': DOUYIN_USER_AGENT } });
      await readBoundedResponse(response);
      const cookies = (response.headers.getSetCookie?.() || []).map(entry => entry.split(';')[0]).filter(entry => /^(?:ttwid|UIFID|UIFID_TEMP|__ac_nonce)=/.test(entry));
      const cookie = cookies.join('; '), ttwid = cookies.find(entry => entry.startsWith('ttwid='));
      if (!ttwid || cookie.length > 16384) throw new Error('暂时无法获取抖音访客信息，请稍后重试。');
      this.visitor = { cookie, expires: this.now() + 10 * 60 * 1000, userUniqueId: (randomBytes(8).readBigUInt64BE() & 9223372036854775807n).toString() };
      return this.visitor;
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
  async sharedRadio(webRid,share,signal) {
    const key=webRid+':'+share.roomId+':'+share.ownerId,now=this.now();
    if(this.endedRadioShares.get(key)>now)return null;
    const url=new URL('https://webcast.amemv.com/douyin/webcast/reflow/'+share.roomId);
    const response=await this.request(url,{signal,redirect:'error',cache:'no-store',headers:{'User-Agent':DOUYIN_USER_AGENT}});
    const gone=response.status===410;
    let room;
    if(gone||response.status===404)await response.body?.cancel();
    else room=reflowRoom(await readBoundedResponse(response),url);
    const matches=room&&room.owner.webRid===webRid&&room.owner.idStr===share.ownerId;
    // An old share can still carry status=2 and expired playback addresses.
    // Live radio pages currently advance lastPingTime about once per minute.
    const age=this.now()/1000-Number(room?.lastPingTime);
    if(gone||matches&&([3,4].includes(room.status)||Number(room.streamCloseTime)>0||room.isReplay||(room.lastPingTime>0&&age>1800))){
      // A new broadcast has a new key and is checked immediately.
      for(const [old,until] of this.endedRadioShares)if(until<=now)this.endedRadioShares.delete(old);
      this.endedRadioShares.set(key,now+600000);
      return null;
    }
    if(!matches||room.status!==2||room.liveTypeAudio!==true||Number(room.mosaicStatus)>0||
      !Number.isFinite(age)||age < -30||age > 180)return null;
    const media=room.streamUrl||{};
    const streams=douyinStreamCandidates({
      flv_pull_url:media.flvPullUrl,flv_pull_url_params:media.flvPullUrlParams,
      hls_pull_url:media.hlsPullUrl,hls_pull_url_map:media.hlsPullUrlMap,hls_pull_url_params:media.hlsPullUrlParams,
      live_core_sdk_data:{pull_data:{stream_data:media.liveCoreSdkData?.pullData?.streamData}},
    },{radio:true});
    const avatar=avatarUrl({avatar_medium:{url_list:room.owner.avatarMedium?.urlList},avatar_thumb:{url_list:room.owner.avatarThumb?.urlList}});
    return {platform:'douyin',webRid,roomId:room.idStr,ownerId:share.ownerId,streaming:true,radio:true,
      title:String(room.title||'抖音电台').slice(0,300),name:String(room.owner.nickname||'抖音直播间').slice(0,100),
      avatarUrl:avatar,stream:streams[0]??null,streams};
  }
  async room(webRid, { signal, radioShare } = {}) {
    if (!/^\d{1,20}$/.test(webRid)) throw new Error('抖音房间编号无效。');
    signal ||= AbortSignal.timeout(15000);
    const login=this.credentials?.get('douyin')||'';
    const visitor=await this.cookie(signal);
    if(login!==(this.credentials?.get('douyin')||''))return this.room(webRid,{signal,radioShare});
    const query = new URLSearchParams({ aid: '6383', app_name: 'douyin_web', live_id: '1', device_platform: 'web',
      language: 'zh-CN', web_rid: webRid, browser_name: 'Chrome', browser_version: '140.0.0.0', browser_language: 'zh-CN',
      browser_platform: 'Win32', is_need_double_stream: 'true', msToken: '' });
    const url = 'https://live.douyin.com/webcast/room/web/enter/?' + query + '&a_bogus=' + encodeURIComponent(signRoomQuery(query.toString(), DOUYIN_USER_AGENT));
    const response = await this.request(url, { signal, redirect:'error', headers: { 'User-Agent': DOUYIN_USER_AGENT, Referer: 'https://live.douyin.com/', Cookie: visitor.cookie } });
    let data; try { data = JSON.parse(await readBoundedResponse(response)); } catch (error) { this.visitor = null; throw new Error('抖音暂时未返回直播信息，请稍后重试。', { cause: error }); }
    if(login!==(this.credentials?.get('douyin')||''))return this.room(webRid,{signal,radioShare});
    if(data.status_code===0&&Array.isArray(data.data?.data)&&data.data.data.length===0){
      // An identified anchor can be offline before a webcast room exists.
      const owner=data.data.user;
      if(validShareId(radioShare?.roomId)&&validShareId(radioShare?.ownerId)&&radioShare.ownerId===owner?.id_str){
        const radio=await this.sharedRadio(webRid,radioShare,signal);
        if(login!==(this.credentials?.get('douyin')||''))return this.room(webRid,{signal,radioShare});
        if(radio)return {...radio,cookie:visitor.cookie,userUniqueId:visitor.userUniqueId};
      }
      if(/^\d{1,20}$/.test(owner?.id_str||'')&&BigInt(owner.id_str)>0n&&typeof owner.nickname==='string'&&owner.nickname.trim())return {platform:'douyin',webRid,ownerId:owner.id_str,roomId:'',streaming:false,title:'',name:owner.nickname.slice(0,100),stream:null,cookie:visitor.cookie,userUniqueId:visitor.userUniqueId};
      const error=new Error('未找到抖音直播间。');error.code='ROOM_NOT_FOUND';throw error;
    }
    const room = data?.data?.data?.[0];
    if (data.status_code !== 0 || !room || ![2,3,4].includes(Number(room.status))) throw new Error('抖音直播信息无效，请稍后重试。');
    const roomId=String(room.id_str||''),ownerId=String(room.owner?.id_str||data.data.user?.id_str||'');
    // Some desktop responses omit live_type_audio for the same verified radio broadcast.
    const sameShare=validShareId(roomId)&&validShareId(ownerId)&&roomId===radioShare?.roomId&&ownerId===radioShare?.ownerId;
    const radio=room.live_type_audio===true||room.live_type_audio==null&&sameShare;
    const streams=Number(room.status)===2?douyinStreamCandidates(room.stream_url,{radio}):[];
    if (!/^\d{1,20}$/.test(roomId)) throw new Error('抖音未返回有效房间编号。');
    if(radio&&sameShare&&Number(room.status)===2&&!streams.length){
      const shared=await this.sharedRadio(webRid,radioShare,signal);
      if(login!==(this.credentials?.get('douyin')||''))return this.room(webRid,{signal,radioShare});
      if(shared?.stream)return {...shared,cookie:visitor.cookie,userUniqueId:visitor.userUniqueId};
    }
    return { platform: 'douyin', webRid, roomId, streaming: Number(room.status) === 2,
      ownerId,
      ...(radio?{radio:true,avatarUrl:avatarUrl(room.owner)||avatarUrl(data.data.user)}:{}),
      title: String(room.title || '抖音直播').slice(0,300), name: String(room.owner?.nickname || data.data.user?.nickname || '抖音直播间').slice(0,100),
      stream:streams[0] ?? null, streams, cookie: visitor.cookie, userUniqueId: visitor.userUniqueId };
  }
  async requestRoster(endpoint,query,cookie,signal) {
    signal.throwIfAborted();
    const response=await this.request('https://live.douyin.com'+endpoint+'?'+query+'&a_bogus='+encodeURIComponent(signRoomQuery(query.toString(),DOUYIN_USER_AGENT)),
      {signal,redirect:'error',headers:{'User-Agent':DOUYIN_USER_AGENT,Referer:'https://live.douyin.com/',Cookie:cookie}});
    return parsePlatformJson(await readBoundedResponse(response,2*1024*1024));
  }
  async radioRoster({roomId,anchorId,layoutId,scene=RADIO_SCENE,signal}) {
    if(!validShareId(roomId)||!validShareId(anchorId))return null;
    signal=signal?AbortSignal.any([signal,AbortSignal.timeout(12000)]):AbortSignal.timeout(12000);
    const query=new URLSearchParams({aid:'6383',app_name:'douyin_web',live_id:'1',device_platform:'web',room_id:roomId,anchor_id:anchorId});
    try {
      const {cookie}=await this.cookie(signal);
      const result=await this.requestRoster('/webcast/linkmic_audience/list/v2/',query,cookie,signal);
      return radioParticipants(result,roomId,anchorId,layoutId,scene);
    } catch(error) {
      if(signal.aborted)throw error;
      return null;
    }
  }
  async linkmic({roomId,anchorId,channel,version,scene,layoutId,signal}) {
    if(![roomId,anchorId,channel].every(value=>/^\d{1,20}$/.test(value)))throw new Error('连麦房间编号无效。');
    const videoLinkmic=scene===DOUYIN_VIDEO_LINKMIC_SCENE;
    const numberedVideo=scene===DOUYIN_NUMBERED_VIDEO_SCENE&&layoutId===DOUYIN_NUMBERED_VIDEO_LAYOUT&&version===DOUYIN_NUMBERED_VIDEO_VERSION;
    if((videoLinkmic||numberedVideo)&&channel!==roomId)throw new Error('连麦房间编号无效。');
    signal=signal?AbortSignal.any([signal,AbortSignal.timeout(12000)]):AbortSignal.timeout(12000);
    const visitor=await this.cookie(signal);
    const audience=version===15||videoLinkmic||numberedVideo;
    const query=new URLSearchParams({aid:'6383',app_name:'douyin_web',live_id:'1',device_platform:'web',
      room_id:roomId,anchor_id:anchorId,...(audience?{}:{channel_id:channel,offset:'0',count:'50',link_status:'4',
        scene:version===2?'1':'7',request_source:version===2?'audience_enter_room':'receive_multi_linker_sei'})});
    const requestRoster=endpoint=>this.requestRoster(endpoint,query,visitor.cookie,signal);
    let result=videoLinkmic?null:await requestRoster(audience?'/webcast/linkmic_audience/list/v2/':'/webcast/linkmic/list/');
    // New video-link rooms report "linkmic has closed" on v2 even while the
    // guest is on screen. Their web player uses v3's occupied positions. Do
    // not retry network/auth/rate-limit failures or infer membership from names.
    if(videoLinkmic||audience&&!numberedVideo&&result?.status_code===31001){
      const current=await requestRoster('/webcast/linkmic_audience/list/v3/'),basic=current?.data?.basic;
      if(current?.status_code!==0||String(basic?.owner_user_id||'')!==anchorId||!Array.isArray(basic?.positions))throw new Error('连麦名单暂时不可用。');
      result={status_code:0,data:{user:basic.positions.slice(0,64)
        .filter(position=>position?.status===1&&String(position.user?.linker_room_id||'')===roomId)
        .map(({user})=>({linkmic_id_str:user.linkmic_id_str,user:{id_str:user.user_id,nickname:user.nickname,
          avatar_medium:{url_list:[user.avatar_medium_url,user.avatar_thumb_url]}}}))}};
    }
    if(result?.status_code!==0||!Array.isArray(result.data?.user))throw new Error('连麦名单暂时不可用。');
    let users=result.data.user.slice(0,64);
    if(numberedVideo){
      // This numbered layout exposes its roster on v2. It carries the
      // room ID and layout so an unrelated or transitioning roster can be rejected.
      const layout=result.data.linker_base_info;
      if(String(result.data.room_id||'')!==roomId||layout?.scene!==scene||layout?.ui_layout!==layoutId)
        throw new Error('连麦名单暂时不可用。');
      users=users.filter(entry=>entry?.link_status===2);
    }
    return users.map(entry=>({linkId:String(entry.linkmic_id_str||''),id:String(entry.user?.id_str||''),name:labelText(entry.user?.nickname),avatarUrl:avatarUrl(entry.user),...(/^[1-9]\d{0,19}$/.test(entry.user?.web_rid||'')?{webRid:entry.user.web_rid}:{})}))
      .filter(person=>/^[\w-]{1,100}$/.test(person.linkId)&&/^\d{1,20}$/.test(person.id));
  }
}
