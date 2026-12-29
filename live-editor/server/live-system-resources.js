import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute=promisify(execFile),appRoot=fileURLToPath(new URL('..',import.meta.url));

export const GiB=1024**3;
export const within=(value,max)=>Number.isFinite(value)&&value>=0&&value<=max;

// The initial encoder probe and the live scheduler must agree on the
// minimum. Faster and reduced-speed work can require additional headroom.
export function minimumLiveMemory(totalBytes,windows){
  return Math.max((windows?3:2)*GiB,totalBytes*(windows ? .2 : .15));
}
export function largeLiveDevice(sample){
  return sample.cores>=8&&sample.totalMemoryBytes>=12*GiB;
}

export function liveResourceHelperPath({env=process.env,root=appRoot}={}) {
  if(env.CAIBO_LIVE_RESOURCE_HELPER)return path.resolve(env.CAIBO_LIVE_RESOURCE_HELPER);
  // The installed app keeps runtimes beside live-editor; development keeps
  // them in the repository's ignored .tools directory. Never compile at run time.
  const bundled=path.basename(path.dirname(root))==='Resources';
  return path.join(path.dirname(root),bundled?'runtime':'.tools/runtime','resources','live-system-resources');
}

export function cpuTotals(cpus=os.cpus()) {
  let total=0,idle=0;
  for(const cpu of cpus){idle+=cpu.times.idle;total+=Object.values(cpu.times).reduce((sum,value)=>sum+value,0);}
  return {total,idle};
}

// The Windows desktop host reports the real AC and battery-saver flags.
// There is no portable Windows temperature reading. Require a measured CPU
// interval and more memory headroom instead of manufacturing a thermal state.
export function measuredLoad(sample) {
  return ['windows-native','macos-native'].includes(sample?.source)&&Number.isInteger(sample.cores)&&sample.cores>=4&&
    Number.isFinite(sample.cpuUsage)&&sample.cpuUsage>=0&&sample.cpuUsage<=1;
}

// Evaluate reported memory, with an extra GiB of free-space headroom on
// Windows. Include machines reporting slightly less than eight GiB. They
// must still clear the full live write, CPU, memory and power checks.
export function smallLiveDevice(sample) {
  return (Number.isInteger(sample?.cores)&&sample.cores<4)||
    !Number.isFinite(sample?.totalMemoryBytes)||sample.totalMemoryBytes<(sample.source==='windows-native'?7:8)*GiB;
}
export function limitedLiveDevice(sample) {
  return sample.cores<6||sample.totalMemoryBytes<=8*GiB;
}

export function windowsLoadReady(sample) {
  return sample?.source==='windows-native'&&measuredLoad(sample);
}

// Only the hardware route can start on a warm Mac. Unknown counters and
// memory pressure never qualify, even if a hardware encoder was found.
export function warmHardwareWait(sample) {
  if(sample?.source!=='macos-native'||sample.thermal!=='fair'||!measuredLoad(sample))return 'thermal-warm';
  if(!Number.isFinite(sample.availableMemoryBytes)||sample.availableMemoryBytes<3*GiB)return 'memory-pressure';
  return sample.cpuUsage>.4?'cpu-busy':null;
}

// Commands are fixed, local, read-only, time-bounded and coalesced. A failed
// refresh replaces an old healthy result: stale safety signals cannot enable work.
export function liveSystemResources({platform=process.platform,now=Date.now,intervalMs=10000,
  helper=liveResourceHelperPath(),windowsHelper=process.env.CAIBO_WIN_POWER_HELPER,
  freeMemory=()=>os.freemem(),cores=()=>os.availableParallelism(),query=(file,args)=>execute(file,args,{timeout:1500,maxBuffer:4096,windowsHide:true}),
  totalMemory=()=>os.totalmem(),cpus=()=>os.cpus()}={}) {
  let cached,pending,checked=-Infinity,previousCpu;
  return async()=>{
    const current=now();
    if(cached&&current>=checked&&current-checked<intervalMs)return cached;
    if(pending)return pending;
    pending=(async()=>{
      if(platform==='win32'&&windowsHelper&&path.win32.isAbsolute(windowsHelper)){
        try {
          const {stdout}=await query(windowsHelper,['--live-power']);
          const power=JSON.parse(stdout),at=now(),total=totalMemory(),free=freeMemory(),count=cores();
          if(power.version!==1||!Number.isFinite(power.sampledAt)||power.sampledAt>at+1000||at-power.sampledAt>5000||
             typeof power.acPower!=='boolean'||typeof power.lowPowerMode!=='boolean'||
             !Number.isFinite(total)||!Number.isFinite(free)||free<0||free>total||!Number.isInteger(count))throw Error('Invalid Windows sample');
          const current=cpuTotals(cpus()),elapsed=previousCpu?current.total-previousCpu.total:0;
          const usage=elapsed>0&&at>previousCpu.at&&at-previousCpu.at<=30000?1-(current.idle-previousCpu.idle)/elapsed:null;
          previousCpu={...current,at};
          return cached={supported:true,source:'windows-native',sampledAt:at,acPower:power.acPower,lowPowerMode:power.lowPowerMode,
            totalMemoryBytes:total,availableMemoryBytes:free,cores:count,cpuUsage:usage};
        } catch {
          previousCpu=undefined;
          return cached={supported:false,reason:'resources-unavailable',sampledAt:now()};
        }
      }
      if(platform!=='darwin')return cached={supported:false,reason:'platform-unavailable',sampledAt:now()};
      try {
        const [native,memory]=await Promise.all([query(helper,[]),query('/usr/bin/memory_pressure',['-Q'])]);
        const sample=JSON.parse(native.stdout),at=now();
        const percent=memory.stdout.match(/System-wide memory free percentage:\s*(\d+)%/);
        if(sample.version!==1||!Number.isFinite(sample.sampledAt)||sample.sampledAt>at+1000||at-sample.sampledAt>5000||
          typeof sample.acPower!=='boolean'||typeof sample.lowPowerMode!=='boolean'||
          !['nominal','fair','serious','critical'].includes(sample.thermal)||!percent||Number(percent[1])>100)
          throw new Error('Untrusted resource sample');
        const total=totalMemory(),cpu=cpuTotals(cpus()),elapsed=previousCpu?cpu.total-previousCpu.total:0;
        const cpuSince=previousCpu?.at;
        const usage=elapsed>0&&at>cpuSince&&at-cpuSince<=30000?1-(cpu.idle-previousCpu.idle)/elapsed:null;
        previousCpu={...cpu,at};
        return cached={supported:true,source:'macos-native',sampledAt:at,acPower:sample.acPower,cores:cores(),
          lowPowerMode:sample.lowPowerMode,thermal:sample.thermal,totalMemoryBytes:total,
          availableMemoryBytes:total*Number(percent[1])/100,cpuSince,cpuUsage:usage===null?null:Math.max(0,Math.min(1,usage))};
      } catch { previousCpu=undefined;return cached={supported:false,reason:'resources-unavailable',sampledAt:now()}; }
    })().finally(()=>{checked=now();pending=null;});
    return pending;
  };
}
