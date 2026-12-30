import {setTimeout as delay} from 'node:timers/promises';
import {measuredLoad} from './live-system-resources.js';

const MiB=1024*1024;
const idle={threads:3,readRate:0,bytesPerSecond:0};
const slow={threads:1,readRate:6,bytesPerSecond:16*MiB};
const normal={threads:1,readRate:12,bytesPerSecond:32*MiB};
const fast={threads:2,readRate:20,bytesPerSecond:64*MiB};

// A fresh writer observation is always mandatory while recording. Power and
// CPU evidence can increase throughput, but cannot override a struggling writer.
export function verificationRate(sample,now=Date.now()){
  if(!sample?.supported||!Number.isFinite(sample.sampledAt)||
      sample.sampledAt>now+1000||now-sample.sampledAt>20000)return slow;
  if(['critical','serious'].includes(sample.thermal)||sample.availableMemoryBytes<768*MiB||
      measuredLoad(sample)&&sample.cpuUsage>=.92)return null;
  if(!measuredLoad(sample)||sample.acPower!==true||sample.lowPowerMode!==false||
      !(sample.availableMemoryBytes>=1536*MiB)||sample.cpuUsage>.76||
      sample.source==='macos-native'&&sample.thermal!=='nominal')return slow;
  return sample.cores>=8&&sample.cpuUsage<=.55&&sample.availableMemoryBytes>=3072*MiB?fast:normal;
}
function deferred(){
  return Object.assign(new Error('等待录制写入恢复后继续核验。'),{code:'CACHE_VERIFY_DEFERRED'});
}

// A single outstanding block belongs to the export. Pressure releases its
// lease and its decoder before waiting. No timer or queue survives cancellation.
export class VerificationBudget {
  constructor(media,signal,operation){
    this.media=media;this.signal=signal;this.operation=operation;
  }
  active(){
    if(this.media.closed||this.signal?.aborted)throw Object.assign(new Error('核验已取消。'),{code:'PREP_CANCELLED'});
  }
  writer(){
    if(!this.media.isRecording?.())return 'idle';
    try{
      const evidence=this.media.cacheWriterHealth?.();
      return evidence?.state==='healthy'?'live':evidence?.state==='limited'?'limited':'wait';
    }
    catch{return 'wait';}
  }
  async admit(){
    this.active();
    const writer=this.writer();
    if(writer==='wait')throw deferred();
    let sample;
    if(writer==='live'){
      try{sample=await this.media.livePreparationResources?.();}catch{/* conservatively paced */}
    }
    this.active();
    this.rate=writer==='idle'?idle:verificationRate(sample);
    if(!this.rate)throw deferred();
    this.check();
    if(this.operation)this.operation.renderPhase=this.rate===idle?'核验弹幕缓存':'录制中 · 限速核验弹幕缓存';
  }
  check(){
    this.active();
    const writer=this.writer();
    if(writer==='wait'||writer!=='idle'&&this.rate===idle)throw deferred();
    return true;
  }
  async pace(bytes){
    this.check();
    if(this.rate?.bytesPerSecond&&this.media.isRecording?.()){
      await delay(Math.ceil(bytes*1000/this.rate.bytesPerSecond),undefined,{signal:this.signal});
      this.check();
    }
  }
  async wait(){
    this.active();
    const op=this.operation,started=performance.now();
    if(op){
      op.renderPhase='等待录制写入稳定，随后继续核验';
      op.cacheWaits=(op.cacheWaits||0)+1;
    }
    try{
      for(;;){
        await delay(500,undefined,{signal:this.signal});
        try{await this.admit();break;}
        catch(error){if(error.code!=='CACHE_VERIFY_DEFERRED')throw error;}
      }
    }finally{
      if(op)op.cacheWaitMs=(op.cacheWaitMs||0)+performance.now()-started;
    }
  }
}
