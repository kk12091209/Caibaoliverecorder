import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { watchBiliChat } from './bili-capture-chat.js';
import { CaptureFiles } from './bili-capture-files.js';
import { captureBroadcast } from './bili-capture-switch.js';
import { isRecordingSpaceError, hasRecordingSpace } from './recording-disk-space.js';
import { recordingDiskLatch } from './recording-disk-latch.js';

function identity(room) {
  return room.streaming && room.uid && room.started ? room.uid+'/'+room.started : '';
}
const refused = () => Error('录制条件已变化，已保留原片。');

export class CaptureRoom {
  constructor(metadata,{api,root,policyFile,event,notice,claim,chat=watchBiliChat,timing,spaceGuard}) {
    Object.assign(this,{metadata,api,root,policyFile,event,notice,claim,chat,timing,spaceGuard});
    this.auto = false;
    this.enabled = false;
    this.failures = 0;
    this.latch = recordingDiskLatch(root);
    this.stopped = this.#latched() ? randomUUID() : '';
    this.control = new AbortController();
  }

  get id() { return this.metadata.roomId; }
  get wanted() { return !this.closed && this.enabled && !this.stopped; }

  writerSample() {
    if (!this.task) return;
    const {id,progress} = this.task;
    const {peakWriteMs,...sample} = progress;
    sample.writerSampledAt = Date.now();
    sample.writeLatencyMs = Math.max(sample.writeLatencyMs,peakWriteMs || 0);
    progress.peakWriteMs = 0;
    return {room:this.id,task:id,sample};
  }

  snapshot() {
    const progress = this.task?.progress;
    const {roomId,shortId,name,title,uid,streaming} = this.metadata;
    return {roomId,shortId,name,title,uid,streaming,autoRecord:this.auto,autoRecordForThisSession:this.wanted,
      recording:!!this.task, recordingTaskId:this.task?.id ?? null, recordingHasOutput:!!progress?.bytes,
      recordingStats:progress ? {totalOutputBytes:progress.bytes,sessionMaxTimestamp:progress.mediaMs} : null,
      recordingProgress:progress && {...progress,writerSampledAt:Date.now()}, recordingPolicyOwnerId:uid,
      recordingPolicyContinuation:!!this.continuation && this.continuation===identity(this.metadata),
      danmakuConnected:!!this.listening, chatError:this.chatError || '', error:this.error || '',
      recordingStopReason:this.stopped?'disk_full':'',diskFullSessionId:this.stopped};
  }

  #latched() {
    const {shortId} = this.metadata;
    return this.latch.isStopped('bilibili',this.id) || !!shortId && this.latch.isStopped('bilibili',shortId);
  }

  #diskStop() {
    this.stopped = randomUUID();
    this.enabled = false;
    try { this.latch.stop('bilibili',this.id); }
    catch { this.notice(this.id,'无法持久保存磁盘停录标记，请检查存储。'); }
    this.error = '原片空间不足，请释放空间后手动开始录制。';
    this.#disable();
    this.notice(this.id,this.error);
  }

  async #permit(meta) {
    if (!this.wanted || this.#latched() || meta.uid!==this.metadata.uid || !this.metadata.streaming) throw refused();
    if (this.policyFile) {
      const stat = await fs.lstat(this.policyFile);
      if (!stat.isFile() || stat.size>1024*1024) throw refused();
      const denied = JSON.parse(await fs.readFile(this.policyFile,'utf8'));
      if (!Array.isArray(denied) || !meta.uid || denied.includes(meta.uid) &&
          !(this.continuation && identity(meta)===this.continuation)) throw refused();
    }
  }

  #schedule(ms) {
    clearTimeout(this.timer);
    if (!this.wanted) return;
    this.timer = setTimeout(()=>void this.probe(),ms);
    this.timer.unref();
  }

  #backoff() {
    this.#schedule(Math.min(30000,(this.timing?.retryMs??1000)*2**Math.min(this.failures++,5)));
  }

  #bridge(xml) {
    xml.bridge();
    this.bridge = xml;
    this.bridgeTimer = setTimeout(()=>void this.#finishBridge(),90000);
    this.bridgeTimer.unref();
  }

  async #finishBridge() {
    clearTimeout(this.bridgeTimer);
    const xml = this.bridge;
    this.bridge = null;
    if (xml) this.closingXml = xml.close();
    await this.closingXml;
  }

  #listen() {
    if (!this.chat || this.listener || !this.wanted) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal,this.control.signal]);
    const listener = this.listener = {controller};
    listener.done = this.chat({api:this.api,id:this.id,signal,
      write:(message,at)=>{ if (!signal.aborted) (this.bridge || this.task?.files)?.chat(message,at); },
      changed:()=>{ if (!signal.aborted) this.#schedule(100); },
      report:message=>{
        if (signal.aborted) return;
        this.listening = message==='已连接弹幕。';
        this.chatError = this.listening ? '' : message;
        this.notice(this.id,message);
      },
    }).catch(()=>{}).finally(()=>{
      if (this.listener===listener) { this.listening=false; this.listener=null; }
    });
  }

  async refreshChat() {
    this.listener?.controller.abort();
    await this.listener?.done;
    if (this.metadata.uid) this.#listen();
  }

  async resolveOwner(signal) {
    if (this.metadata.uid) return;
    if (this.wanted) { await this.probe(); return; }
    // A disabled or disk-latched room may still need an identity for
    // explicit resume. A metadata read must never re-enable either one.
    const next = await this.api.room(this.id,signal);
    signal.throwIfAborted();
    this.claim?.(this,next);
    this.metadata = next;
  }

  probe() {
    if (this.probing) return this.probing;
    const signal = this.control.signal;
    const operation = this.#inspect(signal).catch(()=>{
      if (!signal.aborted) {
        this.error = '暂时无法确认直播状态，稍后自动重试。';
        this.#backoff();
      }
      return false;
    }).finally(()=>{ if (this.probing===operation) this.probing=null; });
    this.probing = operation;
    return operation;
  }

  async #endTask(task, sameBroadcast) {
    task.ended=true;
    // Status and media are separate connections. An offline notification
    // may overtake the last media reads. Drain only the already open file.
    // A different owner/session, a manual stop or a disk latch cancels now.
    if (!sameBroadcast || !task.files.current?.info) {
      task.controller.abort();
      return task.done;
    }
    const deadline=setTimeout(()=>task.controller.abort(),this.timing?.tailLimitMs??3000);
    try {
      task.ending.abort();
      await task.done;
    } finally { clearTimeout(deadline); }
  }

  async #inspect(signal) {
    const next = await this.api.room(this.id,signal);
    signal.throwIfAborted();
    this.claim?.(this,next);
    const previous = this.metadata;
    const changed = previous.uid && (next.uid!==previous.uid ||
      previous.started && next.started && previous.started!==next.started);
    this.metadata = next;
    if (this.#latched() && !this.stopped) this.#diskStop();
    if (!this.wanted) return true;
    this.error = '';
    this.#listen();
    if (changed || !next.streaming) {
      const old = this.task;
      this.continuation = '';
      if (old) await this.#endTask(old,!changed && !next.streaming && previous.roomId===next.roomId);
      await this.#finishBridge();
      signal.throwIfAborted();
      if (previous.streaming) {
        this.event('StreamEnded',{RoomId:this.id,Streaming:false});
        if (!this.auto) { this.#disable(); return true; }
      }
    }
    if (next.streaming && !this.task) {
      await this.#permit(next);
      signal.throwIfAborted();
      this.#startTask(next);
    }
    this.#schedule(next.streaming?15000:30000);
    return true;
  }

  #startTask(meta) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal,this.control.signal]);
    const id = randomUUID();
    const progress = {bytes:0,mediaMs:0,observedAt:Date.now(),writeLatencyMs:0,inFlightWriteSince:null,
      slowWriteAt:0,slowWriteMs:0,longWriteAt:0};
    const report = message=>this.notice(meta.roomId,message);
    const task = this.task = {id,progress,controller,ending:new AbortController()};
    const files = task.files = new CaptureFiles({root:this.root,room:meta,sessionId:id,progress,signal,report,
      beforeOpen:()=>this.#finishBridge(),spaceGuard:this.spaceGuard,permit:()=>this.#permit(meta),emit:(type,data)=>{
        if (type==='FileOpening') { this.continuation=identity(meta); this.error=''; }
        this.event(type,data);
      }});
    const run = async()=>{
      if (!this.latch.prepare('bilibili',meta.roomId)) { this.#diskStop(); return; }
      const routes = await this.api.routes(meta.roomId,signal);
      signal.throwIfAborted();
      await this.#permit(meta);
      await captureBroadcast({api:this.api,id:meta.roomId,routes,signal,ending:task.ending.signal,
        destination:files,report,timing:this.timing,
        confirm:async signal=>{
          const current = await this.api.room(meta.roomId,signal);
          signal.throwIfAborted();
          if (!current.streaming || meta.uid!==current.uid || current.roomId!==meta.roomId ||
              meta.started && current.started && meta.started!==current.started) {
            task.ended=true;
            return false;
          }
          await this.#permit(current);
          return true;
        },
      });
    };
    const failure = error=>{
      if (isRecordingSpaceError(error) || error.code==='RECORDING_LOW_SPACE') this.#diskStop();
      else if (!signal.aborted) {
        this.error = '直播线路或原片写入异常，正在重新检查。';
        report(this.error);
      }
    };
    task.done = run().catch(failure).then(()=>files.close(
      this.wanted && !task.ended && !signal.aborted ? xml=>this.#bridge(xml) : null
    )).catch(failure).finally(()=>{
      if (this.task!==task) return;
      this.task = null;
      const streaming = this.wanted && !task.ended;
      if (!streaming) this.continuation = '';
      this.event('SessionEnded',{RoomId:meta.roomId,SessionId:id,Streaming:streaming,
        StopReason:this.stopped?'disk_full':''});
      if (progress.mediaMs>=30000) this.failures=0;
      if (this.wanted && !signal.aborted && !task.ending.signal.aborted) {
        // An exhausted watchdog already waited through the catch-up window.
        // Refresh the route list once now. A failed refresh must still back off.
        if (task.ended || !this.failures && (progress.mediaMs>=5000 ||
            progress.bytes && Date.now()-progress.observedAt>=8000)) {
          if (!task.ended) this.failures++;
          this.#schedule(0);
        } else this.#backoff();
      }
    });
  }

  async start(resume) {
    if (this.closed) throw refused();
    if (this.stopped) {
      if (resume!==this.stopped) return;
      const originals = path.join(this.root,'originals');
      for (const dir of [this.root,originals,path.join(originals,String(this.id))])
        if (!await hasRecordingSpace(dir) || resume!==this.stopped || this.closed) throw refused();
      const {shortId} = this.metadata;
      if (shortId && this.latch.isStopped('bilibili',shortId)) this.latch.clear('bilibili',shortId);
      this.latch.clear('bilibili',this.id);
      this.stopped = '';
    }
    if (this.control.signal.aborted) this.control = new AbortController();
    this.enabled = true;
    this.error = '';
    void this.probe();
  }

  #disable() {
    this.enabled = false;
    clearTimeout(this.timer);
    this.control.abort();
    this.probing = null;
    this.continuation = '';
  }

  async stop(expected) {
    if (expected && this.task?.id!==expected) return;
    this.#disable();
    await Promise.all([this.task?.done,this.listener?.done]);
    await this.#finishBridge();
  }

  async close() {
    this.closed = true;
    await this.stop();
  }
}
