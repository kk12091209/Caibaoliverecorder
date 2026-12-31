import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { convertLegacy, invalidLegacy, legacyBody, parseConfig } from './bilibili-legacy-config.js';

const maxBytes = 8 * 1024 * 1024;
export const validId=id=>Number.isInteger(id)&&id>0&&id<=2147483647;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
export function defaultCoreConfig(rooms=[]) {
  return {version:3,global:{RecordDanmaku:{HasValue:true,Value:true},RecordDanmakuGift:{HasValue:true,Value:true},RecordDanmakuGuard:{HasValue:true,Value:true},RecordDanmakuSuperChat:{HasValue:true,Value:false},CuttingMode:{HasValue:true,Value:0},RecordDanmakuFlushInterval:{HasValue:true,Value:0}},
    // Never start recording before restoring the saved user intent through the API.
    rooms:rooms.map(room=>({RoomId:{HasValue:true,Value:room.roomId},AutoRecord:{HasValue:true,Value:false}}))};
}
function configProblem(config) {
  if(!object(config))return '顶层必须为对象';
  if(config.version!==3)return '不支持的配置版本';
  // Missing containers use the core defaults; explicit null overrides those
  // defaults and would crash the core before it can expose its HTTP API.
  if(Object.hasOwn(config,'global')&&!object(config.global))return '全局配置 global 结构异常';
  if(Object.hasOwn(config,'rooms')&&!Array.isArray(config.rooms))return '房间列表 rooms 结构异常';
  // The core omits default values when saving: {HasValue:true} is a valid false.
  if(!(config.rooms??[]).every(room=>
    object(room)&&(room.RoomId==null||object(room.RoomId)&&(!room.RoomId.HasValue||validId(room.RoomId.Value)))&&
    (room.AutoRecord==null||object(room.AutoRecord)&&(!room.AutoRecord.HasValue||!Object.hasOwn(room.AutoRecord,'Value')||typeof room.AutoRecord.Value==='boolean'))))return '房间条目结构异常';
  return '';
}

function readDocument(bytes) {
  let text;
  try { text=new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
  catch { throw invalidLegacy(); }
  return parseConfig(text);
}

function legacyIntent(config, inner) {
  if (config.version === 1) {
    if (!object(inner) || ('roomlist' in inner && !Array.isArray(inner.roomlist))) throw invalidLegacy();
    return (inner.roomlist ?? []).map(room => {
      if (!validId(room?.id) || ('enabled' in room && typeof room.enabled !== 'boolean')) throw invalidLegacy();
      return {id:room.id, enabled:room.enabled === true};
    });
  }
  if (('rooms' in config && !Array.isArray(config.rooms)) || ('global' in config && !object(config.global))) throw invalidLegacy();
  return (config.rooms ?? []).map(room => {
    const id = room?.RoomId;
    const auto = room?.AutoRecord;
    if (id?.HasValue !== true || !validId(id.Value) || (auto != null &&
        (!object(auto) || ('HasValue' in auto && typeof auto.HasValue !== 'boolean') ||
         ('Value' in auto && typeof auto.Value !== 'boolean')))) throw invalidLegacy();
    return {id:id.Value, enabled:auto?.HasValue ? auto.Value === true : undefined};
  });
}

function verifyConversion(config, expected) {
  if (configProblem(config) || !config.rooms || config.rooms.length !== expected.length ||
      !config.global || ['Cookie','WebHookUrls','WebHookUrlsV2'].some(key => Object.hasOwn(config.global,key))) {
    throw invalidLegacy();
  }
  for (const [i, {id,enabled}] of expected.entries()) {
    const {RoomId, AutoRecord} = config.rooms[i];
    const actual = AutoRecord?.HasValue ? AutoRecord.Value === true : undefined;
    if (RoomId?.HasValue !== true || RoomId.Value !== id || actual !== enabled) throw invalidLegacy();
  }
}

async function readConfig(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxBytes)
    throw Error('录制核心配置文件异常，已保留原文件。');
  const handle = await fs.open(file, 'r');
  try {
    const opened = await handle.stat();
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size)
      throw Error('读取期间录制配置已变化，请重试。');
    return await handle.readFile();
  } finally { await handle.close(); }
}

async function stage(file, bytes, commit) {
  const temporary = path.join(path.dirname(file), '.config-start-' + randomUUID() + '.tmp');
  const handle = await fs.open(temporary,'wx',0o600);
  try {
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    await commit(temporary);
  } finally { await fs.rm(temporary,{force:true}); }
}

// One backup per distinct input, even if interrupted after backup but before
// replacement. Keep the original bytes, including a BOM or unknown properties.
async function backupConfig(store, original) {
  const directory = path.join(store.root, 'recovery');
  await fs.mkdir(directory, {recursive:true,mode:0o700});
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw Error('录制配置恢复目录异常，已保留原文件。');
  const digest = createHash('sha256').update(original).digest('hex');
  const backup = path.join(directory, 'recorder-config-' + digest + '.json');
  try {
    if (!(await readConfig(backup)).equals(original)) throw Error('录制配置备份核验失败，原件已保留。');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await stage(backup, original, temporary => fs.rename(temporary, backup));
    if (!(await readConfig(backup)).equals(original)) throw Error('录制配置备份核验失败，原件已保留。');
  }
}

function applyStops(config, state) {
  let changed = false;
  for (const raw of config.rooms ?? []) {
    const room = state.get(raw.RoomId?.Value);
    if (!room || (room.enabled && room.autoRecord)) continue;
    if (raw.AutoRecord?.HasValue === true && raw.AutoRecord.Value !== true) continue;
    raw.AutoRecord = {HasValue:true,Value:false};
    changed = true;
  }
  return changed;
}

// Run only after ruling out a live core, before starting a new writer.
// No SQLite or credential migration. The previous desktop also reads V3.
export async function prepareCoreConfig(state, directory, assertOpen, options = {}) {
  const file = path.join(directory, 'config.json');
  const defaults = () => defaultCoreConfig([...state.entries.values()]);
  let original;
  try { original = await readConfig(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    assertOpen();
    await fs.writeFile(file, JSON.stringify(defaults(),null,2), {flag:'wx',mode:0o600,flush:true});
    return;
  }

  let config, problem;
  try { config = readDocument(original); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; problem = 'JSON 无法解析'; }
  const version = config?.version;
  if (object(config) && version === undefined && Object.keys(config).some(key=>key.toLowerCase()==='version'))
    throw Error('录制配置版本标识不明确，已保留原件。');
  const legacy = version === 1 || version === 2;
  if (legacy) {
    const inner = legacyBody(config);
    const expected = legacyIntent(config,inner);
    if (new Set(expected.map(room=>room.id)).size !== expected.length) throw invalidLegacy();
    assertOpen();
    await backupConfig(state.store, original);
    assertOpen();
    config = options.convert ? await options.convert(original, options) : convertLegacy(config,expected,inner);
    verifyConversion(config, expected);
    // A monitor recorded in the editor can be newer than the old core file.
    // Restore any missing rooms in stopped state, then apply saved intent over
    // the authenticated interface after the new process has started.
    const ids = new Set(config.rooms.map(room => room.RoomId.Value));
    for (const entry of state.entries.values()) {
      if (ids.has(entry.roomId) || ids.has(entry.shortId)) continue;
      config.rooms.push(...defaultCoreConfig([entry]).rooms);
    }
  } else {
    if (version !== undefined && version !== 3)
      throw Error('当前程序无法读取此版本的录制配置，已保留原件。请使用匹配的录制核心。');
    problem ||= configProblem(config);
    if (problem) {
      assertOpen();
      await backupConfig(state.store, original);
      config = defaults();
    }
  }
  const changed = applyStops(config, state);
  if (!legacy && !problem && !changed) return;
  const next = JSON.stringify(config, null, 2);
  if (Buffer.byteLength(next)>maxBytes) throw Error('录制配置超出大小限制，原件已保留。');
  assertOpen();
  await stage(file, next, async temporary => {
    if (!(await readConfig(file)).equals(original)) throw Error('录制配置已被修改，已保留最新文件。');
    assertOpen();
    await fs.rename(temporary, file);
  });
  const {store} = state;
  if (legacy) {
    store.diagnostics?.record('配置升级','已备份并转换录制配置 v'+version+' 至 v3，核对房间 '+config.rooms.length+' 个。',{important:true});
  } else if (problem) {
    store.recovery ??= {};
    store.recovery.coreConfigRecovered = true;
    store.diagnostics?.record('数据恢复','录制配置已备份并恢复（'+problem+'）；录像保留，沿用保存的录制开关',{level:'警告',important:true});
  }
}

// Import only room identity and intent. The running capture process never
// reads legacy credentials, custom live hosts, scripts or webhook settings.
export async function captureRooms(state, directory) {
  const bytes = await readConfig(path.join(directory,'config.json'));
  const config = readDocument(bytes);
  if (configProblem(config)) throw invalidLegacy();
  const defaults = new Map();
  for (const row of config.rooms ?? []) {
    if (!row.RoomId?.HasValue) continue;
    const id = row.RoomId.Value;
    if (!state.get(id)) defaults.set(id,{roomId:id,autoRecord:row.AutoRecord?.HasValue===true && row.AutoRecord.Value===true});
  }
  state.capture([...defaults.values()]);
  return [...state.entries.values()].map(({roomId,shortId,name,title,autoRecord,enabled})=>
    ({roomId,shortId,name,title,auto:autoRecord && enabled}));
}

// Keep a legacy rollback possible. Only an explicit add/remove may change the
// roster. Never derive deletions from room scans, timeouts or short-ID changes.
export async function changeCaptureRoom(directory, {roomId,shortId}, remove) {
  if (!validId(roomId)) throw invalidLegacy();
  const file = path.join(directory,'config.json');
  const before = await readConfig(file);
  const config = readDocument(before);
  if (configProblem(config)) throw invalidLegacy();
  const matches = row=>row.RoomId?.HasValue &&
    (row.RoomId.Value===roomId || validId(shortId) && row.RoomId.Value===shortId);
  config.rooms ??= [];
  if (config.rooms.some(matches)!==remove) return;
  if (remove) config.rooms = config.rooms.filter(row=>!matches(row));
  else config.rooms.push(...defaultCoreConfig([{roomId}]).rooms);
  const next = JSON.stringify(config,null,2);
  if (Buffer.byteLength(next)>maxBytes) throw invalidLegacy();
  await stage(file,next,async temporary=>{
    if (!(await readConfig(file)).equals(before)) throw invalidLegacy();
    await fs.rename(temporary,file);
  });
}
