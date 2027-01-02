import {statSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {constants} from 'node:os';
import {recordingAnchor} from './recording-content.js';
import {inside} from './storage-files.js';

const fullIntervalMs=10000,fullBytes=8*1024*1024;
const app=fileURLToPath(new URL('../..',import.meta.url));

export function liveIndexSyncPath(root=app){
  return path.join(root,path.basename(root)==='Resources'?'runtime':'.tools/runtime','resources','live-index-sync.node');
}

// Never load a path from a recording, environment option or preference.
// Unsupported OS, missing component or non-startup storage keeps out.sync().
let loaded;
function systemSync(){
  if(process.platform!=='darwin')return null;
  if(loaded===undefined){
    loaded=null;
    try{
      const device=String(statSync('/System/Volumes/Data',{bigint:true}).dev);
      const {fence,stage}=createRequire(import.meta.url)(liveIndexSyncPath());
      if(typeof fence==='function')loaded={device,fence,stage};
    }catch{/* A development tree can predate the optional native helper. */}
  }
  return loaded;
}

function checkResult(code){
  if(code!==0){
    // Darwin EDQUOT is a POSIX errno without a libuv name.
    const name=Object.keys(constants.errno).find(key=>-constants.errno[key]===code)||'EIO';
    throw Object.assign(new Error('录制分片同步失败 '+name),{code:name});
  }
}

// Only unpublished live cache files and short-lived process markers.
// Both need ordering before dependent writes. The manifest (or pending
// receipt) still fully syncs the live cache before publication. Never
// substitute for a retained workspace, checkpoint or user output.
export async function syncLiveStaging(handle,system=systemSync()){
  if(typeof system?.stage!=='function'||String((await handle.stat({bigint:true})).dev)!==system.device)
    return handle.sync();
  const code=await system.stage(handle.fd);
  if(code===1)return handle.sync();
  checkResult(code);
}

export function eligibleLiveIndex(store,source,stat,device){
  if(!stat||stat.nlink!==1n||!stat.isFile()||String(stat.dev)!==device||
     store.cleanupStorage?.[0]!==device||store.cleanupDatabase?.[0]!==device||
     !inside(path.join(store.root,'originals'),source.path))return false;
  return !!store.get(`SELECT 1 FROM source_file_receipts r
    JOIN sources s ON s.id=r.source AND s.path=r.path
    JOIN source_storage t ON t.source=s.id
    JOIN sessions a ON a.id=s.session
    WHERE s.id=? AND s.session=? AND s.path=? AND s.start=? AND s.closed=0 AND s.error=''
      AND a.status='recording' AND a.deleted_at='' AND a.error='' AND r.anchor=? AND r.fingerprint=''
      AND t.eligible=1 AND t.mode='chunks' AND t.status='new'`,
    source.id,source.session,source.path,source.start,recordingAnchor(stat));
}

// This is exclusively the per-second, re-readable staging copy. Never
// substitute for closing the writer, persisting metadata or sealing exports.
// At most one group per in-memory source. First part, changed input,
// checkpoints and sealed tails always call the ordinary full sync.
export async function syncLiveIndex({store,source,state,original,stat,out,stage},system=systemSync(),now=performance.now()){
  const full=()=>{
    delete state.syncGroup;
    stage('full');
    return out.sync();
  };
  if(!system||source.closed!==0||!original||state.fullSyncOnly||
     !eligibleLiveIndex(store,source,stat,system.device))return full();
  const anchor=recordingAnchor(stat);
  const group=state.syncGroup;
  // A failed ordering request cannot publish this part or extend the group.
  delete state.syncGroup;
  stage('barrier');
  const code=await system.fence(original.fd,out.fd,state.pos);
  if(code===1){
    state.fullSyncOnly=true;
    return full();
  }
  checkResult(code);
  if(!group||group.anchor!==anchor||now<group.at||now-group.at>=fullIntervalMs||
     state.end<group.end||state.end-group.end>=fullIntervalMs/1000||
     state.pos<=group.pos||state.pos-group.pos>=fullBytes){
    await full();
    state.syncGroup={anchor,at:now,pos:state.pos,end:state.end};
  }else state.syncGroup=group;
}

// Record only bounded operation names and timing. Monotonic timing is
// diagnostic only. Scheduling continues to use the entire flush latency.
export function indexWriteStages(health,now=()=>performance.now()){
  let start=now();
  health.writeStage=null;
  health.slowestStage=null;
  health.slowestStageMs=0;
  return stage=>{
    const at=now(),elapsed=at-start;
    if(health.writeStage&&elapsed>health.slowestStageMs){
      health.slowestStage=health.writeStage;
      health.slowestStageMs=elapsed;
    }
    start=at;
    health.writeStage=stage;
    health.writeStageAt=stage?at:null;
  };
}
