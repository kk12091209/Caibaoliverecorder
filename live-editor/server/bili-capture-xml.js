import { ChatIntake } from './chat-intake.js';
import { appendChatXml, openChatXml, xmlText } from './recording-write.js';

const intake = new ChatIntake({now:()=>performance.now(),burstSeconds:4});
const fields = object => Object.entries(object).filter(([,value])=>value!=='' && value!=null)
  .map(([key,value])=>' '+key+'="'+xmlText(value)+'"').join('');
const fixed = ms => (ms/1000).toFixed(3);

function comments(batch, gap) {
  if (!batch) return '';
  return batch.messages.map(m=>'<d p="'+m.time.toFixed(3)+',1,25,'+m.color+','+m.timestamp+',0,'+
    (m.senderId||0)+',0" cb="'+(m.time>=gap?'gap':'1')+'" user="'+xmlText(m.user)+'">'+xmlText(m.text)+'</d>\n').join('')+
    batch.density.map(d=>'<density'+fields({ts:d.second,count:d.count,kept:d.kept,cb:1})+'/>\n').join('');
}

// A slow XML volume can exhaust the bounded side channel, never the video
// writer. Capture the read clock at ingress and publish only committed frames.
export class CaptureXml {
  #extra = [];
  #extraBytes = 0;
  #last;
  #published;
  #flushing;

  static async open(file,room,wall,start,report) {
    const handle = await openChatXml(file);
    try {
      const info = fields({cbclock:1,roomid:room.roomId,shortid:room.shortId||0,name:room.name,title:room.title,start_time:wall});
      await appendChatXml(handle,'<?xml version="1.0" encoding="utf-8"?>\n<i><BililiveRecorderRecordInfo'+info+'/>\n');
      const created = Number((await handle.stat({bigint:true})).birthtimeNs/1000000n);
      return new CaptureXml(handle,room.roomId,created,start,report);
    } catch(error) {
      await handle.close();
      throw error;
    }
  }

  constructor(handle,id,created,start,report) {
    Object.assign(this,{handle,created,start,report});
    this.key = id+'-'+start;
    intake.start(this.key,{start});
    this.timer = setInterval(()=>this.flush(),100);
    this.timer.unref();
  }

  #queue(line) {
    const size = Buffer.byteLength(line);
    if (size>16384 || this.#extra.length>=2000 || this.#extraBytes+size>1024*1024) {
      if (!this.warned) this.report('弹幕写入积压，部分附加事件未保留。');
      this.warned = true;
      return;
    }
    this.#extra.push(line);
    this.#extraBytes += size;
  }

  bridge() { this.gap = (performance.now()-this.start)/1000; }

  chat(message,at) {
    if (this.closed || this.failed || at<this.start || message.lottery ||
        this.gap!==undefined && message.kind!=='d') return;
    const time = (at-this.start)/1000;
    if (message.kind==='d') intake.add(this.key,{...message,time});
    else {
      const head = '<'+message.kind+fields({ts:time.toFixed(3),...message.attributes});
      this.#queue(head+(message.kind==='sc'?'>'+xmlText(message.text)+'</sc>\n':'/>\n'));
    }
  }

  #publish(point) {
    if (!point || point===this.#published) return;
    const prev = this.#published;
    const burst = prev && point.output-prev.output>=750 && point.at-prev.at<250;
    this.#published = point;
    this.#queue('<cbclock'+fields({at:((point.at-this.start)/1000).toFixed(6), input:fixed(point.input),
      output:fixed(point.output),reliable:burst?0:1,
      priorDelay:point.priorDelay && fixed(point.priorDelay)})+'/>\n');
  }

  sample(frame,origin) {
    if (this.closed || this.failed) return;
    const offset = frame.tag.readIntBE(13,3);
    const input = frame.time+offset;
    const output = Math.max(0,frame.time-origin)+offset;
    if (output<0) return;
    const point = {at:frame.at,input,output,priorDelay:frame.priorDelay};
    const previous = this.#last;
    const edge = previous && (point.at-previous.at>1000 || Math.abs(point.output-previous.output)>500 ||
      point.input-point.output!==previous.input-previous.output);
    if (edge) this.#publish(previous);
    if (!this.#published || edge || point.output-this.#published.output>=1000) this.#publish(point);
    this.#last = point;
  }

  flush() {
    if (this.failed) return;
    return this.#flushing ??= this.#drain().catch(()=>{
      this.failed = true;
      clearInterval(this.timer);
      this.report('弹幕文件写入失败，保留已有记录，继续录制视频。');
    }).finally(()=>{this.#flushing = null;});
  }

  async #drain() {
    do {
      const batch = intake.take(this.key,{force:this.closed});
      try {
        if (!this.#extra.length && !batch) break;
        const data = this.#extra.join('')+comments(batch,this.gap);
        this.#extra.length = this.#extraBytes = 0;
        await appendChatXml(this.handle,data);
      } finally { batch?.release(); }
    } while (this.closed);
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    intake.stop(this.key);
    try {
      this.#publish(this.#last);
      await this.#flushing;
      await this.flush();
      if (!this.failed) await appendChatXml(this.handle,'</i>\n');
      await this.handle.sync();
    } catch { this.report('弹幕收尾失败，保留已有记录。'); }
    finally {
      intake.drop(this.key);
      await this.handle.close().catch(()=>this.report('弹幕文件未能正常关闭。'));
    }
  }
}
