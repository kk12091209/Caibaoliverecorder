import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { FLV_HEADER, retime } from './flv-clock.js';
import { CaptureTimeline, sameFormat } from './bili-capture-flv.js';
import { OriginalDiskSpaceGuard } from './recording-disk-space.js';
import { writeAll, removeUnregisteredFile } from './recording-write.js';
import { CaptureXml } from './bili-capture-xml.js';

// Only join a complete, identical suffix with both streams in packet order.
// A timestamp match alone is insufficient (including after encoder restarts).
// For uncertain joins preserve both decodable originals for recording-seams.
export function overlapFrames(tail, frames) {
  const key = frames.findIndex(frame => frame.key);
  if (key !== 0 || !tail.length || !sameFormat(tail[0].epoch, frames[key].epoch)) return 0;
  const from = tail.findIndex(item=>item.key && item.time===frames[key].time);
  if (from < 0 || tail.length-from >= frames.length-key) return 0;
  let audio = 0, video = 0;
  for (let i=from; i<tail.length; i++) {
    const a = tail[i], b = frames[key+i-from];
    if (a.time !== b.time || a.tag[0] !== b.tag[0] || !a.tag.subarray(11,-4).equals(b.tag.subarray(11,-4))) return 0;
    if (a.tag[0]===9) video++;
    else audio++;
  }
  return video >= 2 && (!tail[0].epoch.audio || audio >= 2) ? key+tail.length-from : 0;
}

async function outputFolder(root,id) {
  const originals = path.join(root,'originals');
  const folder = path.join(originals,String(id));
  for (const dir of [originals,folder]) {
    try { await fs.mkdir(dir,{mode:0o700}); }
    catch(error) { if (error.code !== 'EEXIST') throw error; }
    if (!(await fs.lstat(dir)).isDirectory()) throw Error('原片目录无法安全写入。');
  }
  return folder;
}

export class CaptureFiles {
  constructor({root,room,sessionId,emit,report,progress,signal,permit,spaceGuard,beforeOpen}) {
    Object.assign(this,{root,room,sessionId,emit,report,progress,signal,permit,spaceGuard,beforeOpen});
    this.index = 0;
    this.tail = [];
    this.tailBytes = 0;
  }

  chat(message, at) { this.current?.xml?.chat(message,at); }

  async #open(epoch) {
    const {room,signal} = this;
    const dir = await outputFolder(this.root,room.roomId);
    const space = this.spaceGuard ?? new OriginalDiskSpaceGuard(dir, Date.now);
    const header = Buffer.from(FLV_HEADER);
    if (!epoch.audio) header[4] = 1;
    const intro = Buffer.concat([header,retime(epoch.video,0),...(epoch.audio?[retime(epoch.audio,0)]:[])]);
    await space.check(0,intro.length,signal);
    await this.permit();
    await this.beforeOpen?.();
    signal.throwIfAborted();
    const wall = new Date().toISOString();
    const name = wall.replace(/\D/g,'')+'-'+String(this.index++).padStart(4,'0')+'-'+randomUUID();
    const target = path.join(dir,name+'.flv');
    const handle = await fs.open(target,'wx+',0o600);
    this.current = {handle,space,epoch,clock:new CaptureTimeline(),origin:epoch.origin,size:0,duration:0,
      started:performance.now(),dir,name,wall,target,intro};
    await this.#append(intro);
  }

  async #announce(file) {
    const {room} = this;
    const {handle,dir,name,wall} = file;
    const created = (await handle.stat({bigint:true})).birthtimeNs / 1000000n;
    try {
      file.xml = await CaptureXml.open(path.join(dir,name+'.xml'),room,wall,file.started,this.report);
    } catch { this.report('本段弹幕文件无法创建，继续保存视频。'); }
    file.info = {
      RoomId:room.roomId, Name:room.name, Title:room.title, SessionId:this.sessionId,
      FileOpenTime:wall, RelativePath:room.roomId+'/'+name+'.flv',
      FileCreatedUnixMs:Number(created), DanmakuFileCreated:!!file.xml, DanmakuCreatedUnixMs:file.xml?.created,
    };
    file.intro = null;
    this.emit('FileOpening',file.info);
  }

  async #append(bytes) {
    const file = this.current;
    if (file.space.due(file.size,bytes.length)) await file.space.check(file.size,bytes.length,this.signal);
    this.progress.inFlightWriteSince = Date.now();
    const start = performance.now();
    try {
      await writeAll(file.handle,bytes);
      file.size += bytes.length;

    } catch(error) {
      // Roll back only the unfinished batch acknowledged on our own handle.
      try {
        const stat = await file.handle.stat();
        if (stat.nlink===1 && stat.size===file.size+error.partialWriteBytes) await file.handle.truncate(file.size);
      } catch { this.report('未能核实末尾写入，保留已收到的原始数据。'); }
      throw error;
    } finally {
      this.progress.inFlightWriteSince = null;
      this.progress.observedAt = Date.now();
      this.progress.writeLatencyMs = performance.now()-start;
      if(this.progress.writeLatencyMs>500){
        this.progress.longestWriteMs=Math.max(this.progress.longestWriteMs||0,this.progress.writeLatencyMs);
        this.progress.slowWriteAt=this.progress.observedAt;
        this.progress.slowWriteMs=this.progress.writeLatencyMs;
        if(this.progress.writeLatencyMs>1500)this.progress.longWriteAt=this.progress.observedAt;
      }
      this.progress.peakWriteMs = Math.max(this.progress.peakWriteMs||0,this.progress.writeLatencyMs);
    }
  }

  #remember(frame) {
    if (frame.key) {
      this.tail.length = 0;
      this.tailBytes = 0;
    }
    if (frame.key || this.tail.length) {
      this.tailBytes += frame.tag.length;
      if (this.tailBytes > 8*1024*1024 || this.tail.length >= 4096) this.tail.length = 0;
      else this.tail.push(frame);
    }
  }

  async write(frames) {
    for (let begin=0; begin<frames.length;) {
      const epoch = frames[begin].epoch;
      let end = begin+1;
      while (end < frames.length && frames[end].epoch === epoch) end++;
      if (this.current && this.current.epoch !== epoch) {
        const skip = overlapFrames(this.tail,frames.slice(begin,end));
        if (skip) {
          this.current.epoch = epoch;
          begin += skip;
          this.report('接缝逐包相同，跳过重复音视频 '+skip+' 包。');
        } else {
          await this.close();
          this.report('媒体时间或编码配置变化，保留原片并从关键帧新建分段。');
        }
      }
      if (!this.current) await this.#open(epoch);
      await this.#commit(this.current.clock.feed(frames.slice(begin,end)));
      begin = end;
    }
  }

  async #commit(frames) {
    if (!frames.length) return;
    const file = this.current;
    if (!file.info) this.signal.throwIfAborted();
    const packets = frames.map(frame=>retime(frame.tag,frame.time-file.origin-frame.trim));
    await this.#append(packets.length===1 ? packets[0] : Buffer.concat(packets));
    // A short disk write can leave a header without a single picture.
    // Such a path must not arm auto-post or look like a real recording.
    if (!file.info) await this.#announce(file);
    for (const frame of frames) {
      this.#remember(frame);
      const origin = file.origin+frame.trim;
      file.duration = Math.max(file.duration,frame.time-origin);
      if (frame.tag[0]===9) file.xml?.sample(frame,origin);
    }
    this.progress.bytes = (this.previousBytes || 0) + file.size;
    this.progress.mediaMs = (this.previousMs || 0) + file.duration;
  }

  async close(bridge) {
    const file = this.current;
    if (!file) return;
    let flushError;
    try { await this.#commit(file.clock.flush()); }
    catch(error) { flushError = error; }
    this.current = null;
    this.tail.length = 0;
    this.previousMs = this.progress.mediaMs;
    this.previousBytes = this.progress.bytes;
    const video = async()=>{
      try {
        if (!file.info) await removeUnregisteredFile(this.root,file.target,file.handle,file.intro);
        await file.handle.sync();
      } finally { await file.handle.close(); }
    };
    const keep = file.info && file.xml && bridge;
    if (keep) bridge(file.xml);
    const [result] = await Promise.allSettled([video(),keep ? undefined : file.xml?.close()]);
    if (result.status==='rejected') throw result.reason;
    if (file.info) this.emit('FileClosed',{...file.info,FileSize:file.size,FileCloseTime:new Date().toISOString(),
      Duration:file.duration/1000});
    if (flushError) throw flushError;
  }
}
