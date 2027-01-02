// Only the selected, direct FLV input may read ahead, and only while
// an original file write is slow. No parsing, clocks, progress or writes
// advance here. Healthy recordings use the ordinary reader directly.
const maxBytes=8*1024*1024;
const maxChunks=512;
const maxRooms=4;
let rooms=0;

export class RecordingReader {
  #queue=[];
  #pending=null;
  #progress=null;
  #filling=false;
  #closed=false;

  constructor(reader){this.reader=reader;}

  // Driven by the existing recording watchdog, never by a polling task
  // of its own. One consumer, one outstanding transport read per room.
  bufferSlowWrite(progress,now){
    if(this.#closed||!Number.isFinite(progress?.inFlightWriteSince)||
       !(now-progress.inFlightWriteSince>=250))return;
    if(!this.#progress){
      if(rooms>=maxRooms)return;
      rooms++;
      this.#progress=progress;
      progress.queuedInputBytes=0;
    }
    this.#filling=true;
    this.#fill();
  }

  #fill(){
    if(!this.#pending&&this.#queue.length<maxChunks&&this.#progress.queuedInputBytes<maxBytes)
      this.#pending=this.#receive();
  }

  async #receive(){
    try{
      const {done,value}=await this.reader.read();
      const at=performance.now();
      // The consumer may already have claimed this promise. A transport
      // chunk larger than the remaining space stays as the ordinary next
      // read, never copied into the queue. Stop pulling until drained.
      if(!this.#filling||done||!value?.byteLength||
         value.byteLength>maxBytes-this.#progress.queuedInputBytes)
        return {done,value,at};
      // Own just these bytes. A tiny subarray can pin a whole HTTP buffer.
      const chunk={done:false,value:new Uint8Array(value),at};
      this.#queue.push(chunk);
      this.#progress.queuedInputBytes+=chunk.value.byteLength;
      this.#progress.peakQueuedInputBytes=Math.max(this.#progress.peakQueuedInputBytes||0,this.#progress.queuedInputBytes);
      this.#pending=null;
      this.#fill();
    }catch(error){
      // Deliver a failed read after any complete prefix. A disk error
      // or cancellation can close the reader before this is observed.
      return {error};
    }
  }

  read(){
    if(!this.#progress)return this.reader.read();
    this.#filling=false;
    if(this.#queue.length){
      const chunk=this.#queue.shift();
      this.#progress.queuedInputBytes-=chunk.value.byteLength;
      if(!this.#queue.length&&!this.#pending)this.#release();
      return Promise.resolve(chunk);
    }
    const next=this.#pending;
    this.#release();
    return next.then(chunk=>{
      if('error' in chunk)throw chunk.error;
      return chunk;
    });
  }

  #release(){
    this.#filling=false;
    this.#pending=null;
    this.#queue.length=0;
    if(this.#progress){
      this.#progress.queuedInputBytes=0;
      this.#progress=null;
      rooms--;
    }
  }
  cancel(){
    this.#closed=true;
    this.#release();
    return this.reader.cancel();
  }
  releaseLock(){
    this.#closed=true;
    this.#release();
    this.reader.releaseLock();
  }
}
