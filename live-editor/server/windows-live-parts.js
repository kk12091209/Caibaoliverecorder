import {timestamp} from './flv-clock.js';
import {eligibleLiveIndex} from './live-index-sync.js';

// Windows retains a full sync per published file. Reduce physical file
// count, not durability. Only data already available or measured slow
// syncs can extend a one-second boundary. Never cross a 30s render grid.
const maxBytes=4*1024*1024;
const maxTags=4096;

export function observePartSync(state,ms){
  if(!Number.isFinite(ms)||ms<0)return;
  if(ms>=250||ms>=60&&state.previousSlow){
    state.pairBudget=12;
    state.fastParts=0;
  }else if(state.pairBudget){
    state.pairBudget--;
    state.fastParts=ms<25?state.fastParts+1:0;
    if(state.fastParts>=3)state.pairBudget=0;
  }
  state.previousSlow=ms>=60;
}

export function pairFull(part,tag){
  return part.bytes+tag.length>maxBytes||part.parts.length>=maxTags;
}

export function pairWindowsPart(ingest,source,state,stat,time,tag,last){
  if(source.closed!==0||!state.seq||state.pairAt!=null||state.boundary%2!==1||
     time>=state.boundary+1||pairFull(state,tag)||
     ingest.maxBufferedBytes<maxBytes||ingest.maxBufferedTags<maxTags||
     ingest.maxTotalBufferedBytes<ingest.states.size*maxBytes)return false;
  const tail=last&&(last[0]===8||last[0]===9)&&last[12]!==0?timestamp(last)/1000:0;
  const available=tail>=state.boundary+1&&tail<2**31/1000;
  if(!available&&!state.pairBudget)return false;
  if(!stat||!eligibleLiveIndex(ingest.store,source,stat,String(stat.dev)))return false;
  let reserved=maxBytes;
  for(const other of ingest.states.values())if(other!==state)reserved+=Math.max(maxBytes,other.bytes);
  if(reserved>ingest.maxTotalBufferedBytes)return false;
  // Keep the clock of the decision, not the first packet. A network
  // pause must not strand the previous second in memory indefinitely.
  state.pairAt=ingest.now();
  state.boundary++;
  return true;
}
