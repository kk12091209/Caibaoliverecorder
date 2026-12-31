import { protobufFields } from './protobuf-fields.js';

const id = value => /^[1-9]\d{0,19}$/.test(value) ? String(value) : '';
const clip = (value, size=200) => typeof value === 'string' ? value.slice(0,size) : '';
const digits = value => /^\d{1,20}$/.test(value) ? String(value) : '';
const seconds = value => /^\d{10}$/.test(value) ? Number(value)*1000 : 0;
const stampMs = value => seconds(value) || (/^\d{13}$/.test(value)?Number(value):0);

function gift(data, guard=false) {
  const count = Number(data.num), giftId = digits(data.giftId ?? data.gift_id);
  if (!Number.isSafeInteger(count) || count < 1 || count > 1e9) return;
  const key = clip(String(data.tid ?? data.msg_id ?? ''),100);
  return {kind:guard?'guard':'gift',attributes:{
    user:clip(data.uname ?? data.username),uid:id(data.uid),giftid:giftId,
    giftname:clip(data.giftName ?? data.gift_name),giftcount:count,
    level:guard?digits(data.guard_level):'',coin_type:guard?'gold':(['gold','silver'].includes(data.coin_type)?data.coin_type:''),
    unit_coin:guard?'':digits(data.price), total_coin:digits(data.total_coin ?? (guard && count===1 ? data.price : '')),
    eventid:key && key.length<100 ? key+':'+giftId : '', icon:clip(data.gift_info?.img_basic ?? data.img_basic,2048),
  }};
}

// The desk and the V2 gift service use different names for the same fields.
// Decode only the sender and the enabled batch, never retain a profile blob.
function giftsV2(data) {
  if (typeof data.pb !== 'string' || data.pb.length > 128*1024) return [];
  let uid, uname, enabled;
  const gifts = [];
  for (const {wire,field,value} of protobufFields(Buffer.from(data.pb,'base64'),{maxFields:256})) {
    if (!wire && field===1) uid = String(value);
    if (wire===2 && field===2) uname = value.subarray(0,800).toString();
    if (!wire && field===11) enabled = value===1n;
    if (wire===2 && field===10 && gifts.length<128) {
      const item = {};
      for (const sub of protobufFields(value,{maxFields:256})) {
        const name = ({1:'giftId',2:'giftName',3:'num',5:'price',7:'total_coin',8:'coin_type'})[sub.field];
        if (name && sub.wire===([2,8].includes(sub.field)?2:0)) item[name] = sub.value.toString();
      }
      gifts.push(item);
    }
  }
  return enabled ? gifts.map(item=>gift({...item,uid,uname,tid:data.tid,msg_id:data.msg_id})).filter(Boolean) : [];
}

export class CaptureMessages {
  #activities = new Map();
  #sequence = 0;
  constructor(roomId) { this.roomId = roomId; }

  #lottery(cmd, data, now) {
    const anchor = cmd.startsWith('ANCHOR_LOT_');
    const number = id(anchor?data.id:data.lot_id);
    if (!number || anchor && cmd==='ANCHOR_LOT_START' && Number(data.room_id)!==this.roomId) return;
    const key = (anchor?'anchor:':'red-pocket:') + number;
    if (this.#activities.size>=64 && !this.#activities.has(key)) return;
    if (!cmd.endsWith('_START')) {
      this.#activities.set(key,{until:now+3600000,closed:true});
      return;
    }
    const server = seconds(data.current_time);
    const start = anchor ? server : seconds(data.start_time);
    const end = anchor ? start+Number(data.time)*1000 : seconds(data.end_time);
    if (this.#activities.get(key)?.closed || !start || !server || !Number.isSafeInteger(end) ||
        end<=server || end<=start || end-start>3600000 || end-server>3600000 ||
        !data.danmu || typeof data.danmu!=='string' || data.danmu.length>1024) return;
    this.#activities.set(key,{start,end,text:data.danmu,until:now+end-server});
  }

  parse(event,now=performance.now()) {
    const cmd = event?.cmd?.split(':')[0];
    const data = event?.data ?? {};
    for (const obj of [event,data]) for (const field of ['roomid','room_id'])
      if (obj?.[field]!=null && Number(obj[field])!==this.roomId) return [];
    for (const [key,item] of this.#activities) if (now>=item.until) this.#activities.delete(key);
    if (cmd==='LIVE' || cmd==='PREPARING') this.#activities.clear();
    if (['ANCHOR_LOT_START','ANCHOR_LOT_END','ANCHOR_LOT_AWARD','POPULARITY_RED_POCKET_START',
      'POPULARITY_RED_POCKET_WINNER_LIST'].includes(cmd)) this.#lottery(cmd,data,now);
    if (cmd==='DANMU_MSG') {
      const info = event.info;
      if (!Array.isArray(info?.[0]) || typeof info[1]!=='string' || !info[1] || info[1].length>2048) return [];
      const stamp = stampMs(info[0][4]);
      let lottery;
      for (const [key,item] of this.#activities)
        if (!item.closed && stamp>=item.start && stamp<item.end && info[1]===item.text) lottery=key;
      return [{kind:'d',id:String(++this.#sequence),text:info[1],timestamp:stamp,lottery,
        user:clip(info[2]?.[1]),senderId:id(info[2]?.[0]),color:digits(info[0][3])||'16777215'}];
    }
    if (cmd==='SEND_GIFT_V2') return giftsV2(data);
    if (cmd==='SEND_GIFT' || cmd==='GUARD_BUY') return [gift(data,cmd==='GUARD_BUY')].filter(Boolean);
    if (cmd==='SUPER_CHAT_MESSAGE_DELETE' && Array.isArray(data.ids))
      return data.ids.slice(0,256).map(id).filter(Boolean).map(scid=>({kind:'sc_retract',attributes:{scid}}));
    if (cmd==='SUPER_CHAT_MESSAGE' && typeof data.message==='string')
      return [{kind:'sc',text:clip(data.message,10000),attributes:{scid:id(data.id),user:clip(data.user_info?.uname),
        uid:id(data.uid),price:digits(data.price),time:digits(data.time),headcolor:clip(data.background_top_color,30),
        bodycolor:clip(data.background_bottom_color ?? data.background_color,30)}}];
    return [];
  }
}
