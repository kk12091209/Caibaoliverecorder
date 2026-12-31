import { timestamp } from './flv-clock.js';
import { hasIdr, nalLengthWidth } from './avc-keyframe.js';

const maxTag = 16 * 1024 * 1024;
const wrap = 2 ** 32;
const invalid = () => Error('直播流包含无法确认的 FLV 数据。');

// Own each tag once. A large IDR can arrive over hundreds of reads. Do not
// repeatedly copy the accumulated bytes or keep a whole HTTP buffer pinned.
export class CaptureFlv {
  #part = Buffer.allocUnsafe(13);
  #offset = 0;
  #header = true;
  #width = 0;
  #last = new Map();
  #audio;
  #video;
  #epoch;
  #base = 0;
  #maximum = 0;
  #lead = [];
  #leadBytes = 0;

  #split() {
    this.#epoch = null;
    this.#last.clear();
    this.#base = this.#maximum = 0;
    this.#lead.length = this.#leadBytes = 0;
  }

  #configure(tag, video) {
    const previous = video ? this.#video : this.#audio;
    if (previous && tag.subarray(11,-4).equals(previous.subarray(11,-4))) return;
    if (video) {
      this.#width = nalLengthWidth(tag);
      if (!this.#width) throw invalid();
      this.#video = tag;
    } else {
      // Some HLS remuxers first announce AAC without an AudioSpecificConfig.
      if (tag.length === 17) return;
      if (tag.length < 19) throw invalid();
      this.#audio = tag;
      // MPEG-TS can provide the first complete AAC parameters after the
      // opening IDR. Admission still holds this prefix until both tracks
      // have advanced. This is not a change to an existing codec.
      if (!previous && this.audioExpected && this.#epoch) {
        this.#epoch.audio = tag;
        return;
      }
    }
    if (this.#epoch) this.#split();
  }

  #media(tag, at, output) {
    const type = tag[0], video = type === 9;
    if (type === 18) return; // Never copy the CDN's stale duration or keyframe index.
    if ((type !== 8 && !video) || tag.length < (video ? 20 : 17) ||
        (video ? (tag[11] & 15) !== 7 : tag[11] >> 4 !== 10)) throw invalid();
    if (!tag[12]) return this.#configure(tag, video);
    if (video && tag[12] === 2) return this.#split();
    if (tag[12] !== 1 || tag.length === (video ? 20 : 17)) throw invalid();
    if (video ? !this.#video : !this.#audio) return;

    const raw = timestamp(tag);
    let time = raw + this.#base;
    if (time < this.#maximum - wrap / 2) time += wrap;
    else if (time > this.#maximum + wrap / 2 && this.#base) time -= wrap;
    const last = this.#last.get(type);
    if (last !== undefined && (time < last - 1000 || time > last + 15000)) {
      this.#split();
      time = raw;
    }
    this.#maximum = Math.max(this.#maximum, time);
    this.#base = Math.floor(this.#maximum / wrap) * wrap;
    this.#last.set(type, Math.max(this.#last.get(type) ?? time, time));
    const key = video && tag[11] >> 4 === 1 && hasIdr(tag,this.#width);
    if (!this.#epoch && !key) {
      if (!video) {
        this.#lead.push({tag,time,at,key});
        this.#leadBytes += tag.length;
        while (this.#leadBytes > 512 * 1024 || this.#lead.length > 128)
          this.#leadBytes -= this.#lead.shift().tag.length;
      }
      return;
    }
    if (!this.#epoch) {
      const audio = this.#lead.filter(item => item.time >= time - 1000 && item.time <= time + 1000);
      const origin = Math.min(time, ...audio.map(item => item.time));
      this.#epoch = {video:this.#video, audio:this.#audio, origin};
      for (const frame of audio) output.push({...frame, epoch:this.#epoch});
      this.#lead.length = this.#leadBytes = 0;
    }
    // Never flatten a late packet from the previous epoch onto the new one.
    if (time < this.#epoch.origin - 1000) throw invalid();
    output.push({tag,time,at,key,epoch:this.#epoch});
  }

  feed(chunk, at = performance.now(), limit = maxTag) {
    const output = [];
    try {
      for (let i = 0; i < chunk.length;) {
        const count = Math.min(chunk.length-i, this.#part.length-this.#offset);
        this.#part.set(chunk.subarray(i,i+count), this.#offset);
        this.#offset += count;
        i += count;
        if (this.#offset !== this.#part.length) continue;
        const part = this.#part;
        if (this.#header) {
          if (part.readUInt32BE() !== 0x464c5601 || part.readUInt32BE(5) !== 9 || part.readUInt32BE(9) !== 0)
            throw invalid();
          this.audioExpected = !!(part[4] & 4);
          this.#header = false;
        } else if (part.length === 11) {
          const size = part.readUIntBE(1,3) + 15;
          if (size > maxTag || size > limit || part.readUIntBE(8,3) !== 0) throw invalid();
          this.#part = Buffer.allocUnsafe(size);
          this.#part.set(part);
          continue;
        } else {
          if (part.readUInt32BE(part.length-4) !== part.length-4) throw invalid();
          this.#media(part, at, output);
        }
        this.#part = Buffer.allocUnsafe(11);
        this.#offset = 0;
      }
    } catch (error) {
      // The complete prefix from this read still belongs to the original.
      error.frames = output;
      throw error;
    }
    return output;
  }
}


// Collapse only a corroborated hole in the same transport. A stall followed
// by contiguous packets, or a quiet video track over live audio, is not loss.
// Preserve both original receipt times and PTS for the editor's gap archive.
export class CaptureTimeline {
  #latest = new Map();
  #held = [];
  #bytes = 0;
  #trim = 0;

  #accept(frame) {
    const track = frame.tag[0], last = this.#latest.get(track);
    const delta = frame.time-last?.time;
    if (!last || delta>0) {
      const regular = delta>0 && delta<500;
      // A slow read can group the last packets before an outage. Retain
      // only one recent pre-stall observation, never the packet buffers.
      const prior = last?.prior ?? last;
      const late = regular && last?.step ? frame.at-prior.at-(frame.time-prior.time) : 0;
      this.#latest.set(track,{at:frame.at,time:frame.time,step:regular ? delta : last?.step,
        prior:late>350 && late<=2000 && frame.time-prior.time<=2000 ? prior : undefined});
    }
    frame.trim = this.#trim;
    return frame;
  }

  #gap(frame, track) {
    if (!track?.step) return 0;
    const input = frame.time-track.time;
    if (input<=1000) return 0;
    const wall = frame.at-track.at;
    if (Math.abs(wall-input)<=350) return input-track.step;
    // Never widen the jitter threshold. Require actual silence plus the
    // same source clock on the other side of a bounded, observed delay.
    const prior = track.prior;
    if (!prior || wall<=1000 || wall>=input ||
        Math.abs(frame.at-prior.at-(frame.time-prior.time))>350) return 0;
    return input-track.step;
  }

  feed(frames) {
    const output = [];
    for (const frame of frames) {
      const first = this.#held[0];
      if (first) {
        if (first.tag[0]!==frame.tag[0]) {
          const trim = Math.min(this.#gap(first,this.#latest.get(first.tag[0])),
            this.#gap(frame,this.#latest.get(frame.tag[0])));
          if (trim>0) {
            this.#trim += trim;
            const last = this.#latest.get(9);
            const video = first.tag[0]===9 ? first : frame;
            if (last.prior && video.time-last.time-(video.at-last.at)>350) {
              video.priorDelay = last.at-last.prior.at-(last.time-last.prior.time);
            }
          }
          output.push(...this.flush(),this.#accept(frame));
          continue;
        }
        if (frame.at-first.at>350 || this.#held.length>=64 || this.#bytes+frame.tag.length>1024*1024)
          output.push(...this.flush());
      }
      if (this.#held.length || this.#latest.size===2 && this.#gap(frame,this.#latest.get(frame.tag[0]))) {
        this.#held.push(frame);
        this.#bytes += frame.tag.length;
      } else output.push(this.#accept(frame));
    }
    return output;
  }

  flush() {
    const held = this.#held;
    this.#held = [];
    this.#bytes = 0;
    return held.map(frame=>this.#accept(frame));
  }
}

export function sameFormat(a,b) {
  return a.video.subarray(11,-4).equals(b.video.subarray(11,-4)) &&
    (!a.audio && !b.audio || !!a.audio && !!b.audio && a.audio.subarray(11,-4).equals(b.audio.subarray(11,-4)));
}
