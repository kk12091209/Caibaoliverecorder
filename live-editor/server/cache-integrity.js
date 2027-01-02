import {syncLiveStaging} from './live-index-sync.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {checkedFile, fingerprint} from './storage-files.js';
import {preparedVideoClock} from './export-encoding.js';

export const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const changed = () => Object.assign(new Error('预处理文件在核对期间变化。'), {code:'PREP_STALE'});
const same = (stat, expected) => stat.isFile() && stat.nlink===1n &&
  ['dev','ino','size','mtimeNs','ctimeNs'].every(k=>String(stat[k])===String(expected[k]));

// One bounded pass. New blocks are hashed as they are copied, without a second
// disk read or a shared inode with a checkpoint or an encoder's output.
export async function cacheBytes(root,file,expected,check,{destination,created,budget,liveStaging}={}) {
  check();
  const input=await fs.open(file,'r');
  let output;
  try {
    if(!same(await input.stat({bigint:true}),expected))throw changed();
    const size=Number(expected.size);
    if(!Number.isSafeInteger(size)||size<=0)throw changed();
    const hash=createHash('sha256'),buf=Buffer.allocUnsafe(Math.min(512*1024,size));
    if(destination){
      output=await fs.open(destination,'wx',0o600);
      created?.(await output.stat({bigint:true}));
    }
    for(let pos=0;pos<size;){
      check();
      const length=Math.min(buf.length,size-pos);
      if(budget)await budget.pace(length);
      const {bytesRead}=await input.read(buf,0,length,pos);
      if(!bytesRead)throw changed();
      const chunk=buf.subarray(0,bytesRead);
      hash.update(chunk);
      if(output)await output.writeFile(chunk);
      pos+=bytesRead;
    }
    if(output)await (liveStaging?syncLiveStaging(output):output.sync());
    check();
    if(!same(await input.stat({bigint:true}),expected)||!same(await checkedFile(root,file),expected))throw changed();
    return hash.digest('hex');
  } finally {
    try {
      await input.close();
      if(output)created?.(await output.stat({bigint:true}));
    } finally {await output?.close();}
  }
}

// Before per-video hashes existed, Windows propagated the same ACL change to
// the three files in a generation. A lone timestamp change is never enough.
// This only admits a full media audit, never a hit by itself.
export function legacyAclWave(saved, video, owner, manifest, platform=process.platform) {
  if(platform!=='win32')return false;
  try {
    const values=[video,owner,manifest].map(s=>BigInt(s.ctimeNs));
    return values[0]>BigInt(saved.ctimeNs)&&[video,owner,manifest].every((s,i)=>
      values[i]>BigInt(s.mtimeNs)&&values[i]-values[0]<=250000000n&&values[0]-values[i]<=250000000n);
  }catch{return false;}
}

export async function validateLegacyVideo(pipeline,plan,file,frames,signal,background=false,budget) {
  const {media}=pipeline,{fps,width,height,reorderFrames=0}=plan.profile;
  // Passive preparation never borrows the foreground verification slot.
  const allowed=()=>budget?budget.check():!media.isRecording?.()&&!media.closed&&!signal?.aborted;
  if(!allowed())return false;
  const info=await media.probe(file,{signal,background});
  if(!allowed()||info.width!==width||info.height!==height||info.pixelFormat!=='yuv420p'||info.audioStreams!==0||
     !preparedVideoClock(info,frames,fps,reorderFrames))return false;
  const stop=new AbortController();
  const cancel=signal?AbortSignal.any([signal,stop.signal]):stop.signal;
  let decoded=0,interrupted;
  const monitor=()=>{
    if(cancel.aborted)return;
    try{if(!allowed())stop.abort();}
    catch(error){interrupted=error;stop.abort();}
  };
  const {threads=3,readRate=0}=budget?.rate??{};
  const timer=budget&&setInterval(monitor,350);
  try{
    await media.process(['-xerror','-err_detect','explode','-threads',String(threads),
      ...(readRate?['-readrate',String(readRate)]:[]),'-i',file,
      '-map','0:v:0','-an','-fps_mode','passthrough','-f','null','-'],{
      signal:cancel,background,stage:'cacheCheck',onFrame:n=>{decoded=n;monitor();}
    });
  }catch(error){throw interrupted??error;}
  finally{clearInterval(timer);}
  if(interrupted)throw interrupted;
  if(!allowed()||cancel.aborted||decoded!==frames)return false;
  pipeline.encodedInfo.set(file,info);
  while(pipeline.encodedInfo.size>512)pipeline.encodedInfo.delete(pipeline.encodedInfo.keys().next().value);
  return true;
}

// The original cache manifest is immutable. Keep recovered evidence separately
// and bind it to a specific generation, input key and original file identity.
export function recoveryReceipts(store) {
  if(!store?.db)return;
  const name=entry=>'render-proof:'+path.basename(entry.directory);
  const binding=entry=>createHash('sha256').update(JSON.stringify([entry.key,entry.fileIdentity])).digest('hex');
  return {
    read(entry) {
      const value=store.get('SELECT value FROM settings WHERE key=?',name(entry))?.value;
      if(value===undefined)return;
      const r=JSON.parse(value);
      if(r?.binding!==binding(entry)||!validDigest(r.sha256))throw changed();
      return r;
    },
    save(entry,stat,sha256) {
      store.setting(name(entry),{binding:binding(entry),identity:fingerprint(stat),sha256});
    },
    remove(entry) { store.run('DELETE FROM settings WHERE key=?',name(entry)); }
  };
}
