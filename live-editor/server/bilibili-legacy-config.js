// Historical V1/V2 wire format. Only these typed options have a V3 equivalent.
// Credentials and callbacks remain in the private byte-for-byte backup only.
export const invalidLegacy = () => Error('旧版录制配置无法完整转换，原件已保留。请检查版本、房间及录制设置。');

// JSON.parse accepts the last occurrence of a key. Do not let a duplicate
// silently replace a room, a stop instruction or the schema version. Validate
// syntax first, then scan just the field names (including escaped names).
export function parseConfig(text) {
  if (typeof text!=='string') throw invalidLegacy();
  const document = JSON.parse(text);
  const keys = [];
  for (let i=0; i<text.length; ++i) {
    if (text[i]==='{') {
      if (keys.length>=64) throw invalidLegacy();
      keys.push(new Set());
    }
    if (text[i]==='}') keys.pop();
    if (text[i]!=='"') continue;
    const start=i;
    while (text[++i]!=='"') if (text[i]==='\\') ++i;
    let next=i+1;
    while (/\s/.test(text[next])) ++next;
    if (text[next]!==':') continue;
    const key=JSON.parse(text.slice(start,i+1)).toLowerCase();
    if (keys.at(-1).has(key)) throw invalidLegacy();
    keys.at(-1).add(key);
  }
  return document;
}

const shared = {
  RecordMode:['Standard','RawData'], CuttingMode:['Disabled','ByTime','BySize'],
  CuttingNumber:10, RecordDanmaku:false, RecordDanmakuRaw:false, RecordDanmakuSuperChat:false,
  RecordDanmakuGift:false, RecordDanmakuGuard:false, RecordingQuality:'',
};
const roomFields = {...shared,RoomId:0,AutoRecord:false};
const globalFields = {
  ...shared, TimingStreamRetry:6000, TimingStreamConnect:5000, TimingCheckInterval:300,
  TimingDanmakuRetry:15000, TimingWatchdogTimeout:10000, RecordDanmakuFlushInterval:20,
  LiveApiHost:'https://api.live.bilibili.com', WpfShowTitleAndArea:false, TimingStreamRetryNoQn:0,
  RecordFilenameFormat:'{roomid}-{name}/录制-{roomid}-{date}-{time}-{title}.flv',
};
const v1Names = {
  timing_stream_retry:'TimingStreamRetry', timing_stream_connect:'TimingStreamConnect',
  timing_danmaku_retry:'TimingDanmakuRetry', timing_check_interval:'TimingCheckInterval',
  timing_watchdog_timeout:'TimingWatchdogTimeout', record_danmaku_flush_interval:'RecordDanmakuFlushInterval',
  cutting_mode:'CuttingMode', cutting_number:'CuttingNumber', record_danmaku:'RecordDanmaku',
  record_danmaku_raw:'RecordDanmakuRaw', record_danmaku_sc:'RecordDanmakuSuperChat',
  record_danmaku_gift:'RecordDanmakuGift', record_danmaku_guard:'RecordDanmakuGuard',
  live_api_host:'LiveApiHost', record_filename_format:'RecordFilenameFormat',
};
// Historical JSON readers accepted case-insensitive field names. Match
// only known entries after rejecting duplicate aliases in parseConfig.
const names = new Map(['roomlist','id','enabled','rooms','global','data','HasValue','Value',
  ...Object.keys(roomFields),...Object.keys(globalFields),...Object.keys(v1Names)].map(k=>[k.toLowerCase(),k]));
function normalizeKeys(object) {
  if (!object || typeof object!=='object' || Array.isArray(object)) return;
  for (const key of Object.keys(object)) {
    const name=names.get(key.toLowerCase());
    if (name && name!==key) {
      object[name]=object[key];
      delete object[key];
    }
  }
}
export function legacyBody(config) {
  normalizeKeys(config);
  if (config.version===1) {
    let data;
    try { data=parseConfig(config.data); } catch { throw invalidLegacy(); }
    normalizeKeys(data);
    if (Array.isArray(data?.roomlist)) data.roomlist.forEach(normalizeKeys);
    return data;
  }
  const normalizeOptions=fields=>{
    normalizeKeys(fields);
    if (fields && typeof fields==='object') Object.values(fields).forEach(normalizeKeys);
  };
  normalizeOptions(config.global);
  if (Array.isArray(config.rooms)) config.rooms.forEach(normalizeOptions);
}

const tokens = {
  date:'{{ "now" | format_date: "yyyyMMdd" }}', time:'{{ "now" | format_date: "HHmmss" }}',
  ms:'{{ "now" | format_date: "fff" }}', random:'{% random 3 %}', roomid:'{{ roomId }}',
  title:'{{ title }}', name:'{{ name }}', parea:'{{ areaParent }}', area:'{{ areaChild }}',
};

function typed(value, spec) {
  if (Array.isArray(spec)) {
    const index=typeof value==='string' ? spec.findIndex(s=>s.toLowerCase()===value.toLowerCase()) : value;
    if (Number.isInteger(index) && index>=0 && index<spec.length) return index;
  } else if (typeof spec==='number') {
    if (Number.isInteger(value) && value>=0 && value<=0xffffffff) return value;
  } else if (typeof value===typeof spec || (value===null && typeof spec==='string')) return value;
  throw invalidLegacy();
}

// False, zero, or null are omitted on the wire. HasValue still matters.
const option = value => value===false || value===0 || value==null ? {HasValue:true} : {HasValue:true,Value:value};
function fromV2(input, fields) {
  const output={};
  for (const [key,spec] of Object.entries(fields)) {
    const entry=input[key];
    if (entry===undefined) continue;
    if (!entry || typeof entry!=='object' || Array.isArray(entry) ||
        ('HasValue' in entry && typeof entry.HasValue!=='boolean')) throw invalidLegacy();
    if (!entry.HasValue) continue;
    output[key]=option('Value' in entry ? typed(entry.Value,spec) : undefined);
  }
  return output;
}

export function convertLegacy(document, intent, data) {
  let global, rooms;
  if (document.version===1) {
    global={};
    for (const [field,key] of Object.entries(v1Names)) {
      if (!(field in data)) continue;
      const spec=globalFields[key], value=typed(data[field],spec);
      if (value!=null && value!==(Array.isArray(spec)?0:spec)) global[key]=option(value);
    }
    rooms=intent.map(({id,enabled})=>({RoomId:option(id),AutoRecord:option(enabled)}));
  } else {
    global=fromV2(document.global??{},globalFields);
    rooms=(document.rooms??[]).map(row=>fromV2(row,roomFields));
  }
  const template=global.RecordFilenameFormat?.Value;
  if (template!=null) {
    global.FileNameRecordTemplate=option(template.replace(/\{(date|time|ms|random|roomid|title|name|parea|area)\}/g,
      (_,name)=>tokens[name]));
  }
  delete global.RecordFilenameFormat;
  return {version:3,global,rooms};
}
