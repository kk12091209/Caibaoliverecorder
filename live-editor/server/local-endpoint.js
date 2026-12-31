import net from 'node:net';
import { recorderExecutable } from './recorder-runtime.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {stopMacCore} from './mac-core-stop.js';
const execFileAsync=promisify(execFile);

// Finder launches without a locale. In the C locale macOS ps escapes Chinese
// paths as M-... sequences, so exact ownership checks reject our own core.
// Set UTF-8 only for ps; keep the full executable/argv identity checks intact.
const macProcessInfo=(args,options={})=>execFileAsync('/bin/ps',['-ww',...args],{
  timeout:5000,...options,env:{...process.env,LC_ALL:'en_US.UTF-8'}
});

// Darwin ps prints argv separated by spaces. Match the complete launch shape,
// executable and final data directory; never infer ownership from a name/PID.
export function macCorePort(command,{executable,directory}){
  if(!command.startsWith(executable+' ')||!command.endsWith(' '+directory))return null;
  const middle=command.slice(executable.length,command.length-directory.length);
  const match=/^ run --http-bind http:\/\/127\.0\.0\.1:(\d+) --http-basic-user editor --http-basic-pass [a-f0-9]{48} --enable-file-browser false $/.exec(middle);
  return match&&browserAccessiblePort(Number(match[1]))?Number(match[1]):null;
}
async function macOwnedCore(pid,identity,strict=false){
  try{
    const {stdout:exe}=await macProcessInfo(['-p',String(pid),'-o','comm=']);
    if(exe.trim()!==identity.executable)return null;
    const {stdout:command}=await macProcessInfo(['-p',String(pid),'-o','command=']);
    const args=command.trimEnd();
    const port=macCorePort(args,identity);
    if (strict && !port && args.endsWith(' '+identity.directory)) throw ownershipError();
    return port?{pid,port,...identity}:null;
  }catch(error){
    if (strict && error.code!==1) throw ownershipError();
    return null;
  }
}

// HTTP Fetch/WebView2 blocks these even on loopback. Keep the OS allocation,
// but retry before publishing an inaccessible address.
// https://fetch.spec.whatwg.org/#port-blocking
const blockedPorts=new Set([
  0,1,7,9,11,13,15,17,19,20,21,22,23,25,37,42,43,53,69,77,79,87,95,
  101,102,103,104,109,110,111,113,115,117,119,123,135,137,139,143,161,179,
  389,427,465,512,513,514,515,526,530,531,532,540,548,554,556,563,587,601,
  636,989,990,993,995,1719,1720,1723,2049,3659,4045,4190,5060,5061,6000,
  6566,6665,6666,6667,6668,6669,6679,6697,10080,
]);
export const browserAccessiblePort=port=>Number.isInteger(port)&&port>0&&port<65536&&!blockedPorts.has(port);
export async function listenLocal(server,port=0){
  if(port!==0&&!browserAccessiblePort(port))throw new Error('本机服务地址不可访问，请使用自动分配或有效端口。');
  for(let attempt=0;attempt<32;attempt++){
    await new Promise((resolve,reject)=>{
      const ready=()=>{server.off('error',failed);resolve();};
      const failed=error=>{server.off('listening',ready);reject(error);};
      server.once('error',failed);server.once('listening',ready);
      server.listen(port,'127.0.0.1');
    });
    const allocated=server.address().port;
    if(browserAccessiblePort(allocated))return allocated;
    await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  }
  throw new Error('暂时无法自动分配可访问的本机地址，请重试。');
}
export async function availableLocalPort(){
  const listener=net.createServer();
  try{return await listenLocal(listener);}
  finally{if(listener.listening)await new Promise(resolve=>listener.close(resolve));}
}
// A failed process query or multiple matching writers is not evidence that
// the directory is free. Only a verified empty result permits a fresh launch.
function ownershipError() {
  return Object.assign(Error('暂时无法唯一确认本机录制核心，已暂停启动，稍后重试。'),
    {code:'RECORDER_OWNERSHIP_UNCERTAIN'});
}

export function uniqueCore(identity, candidates) {
  if (!Array.isArray(candidates) || candidates.length > 1) throw ownershipError();
  if (!candidates.length) return null;
  const {pid,port}=candidates[0] ?? {};
  if (!Number.isSafeInteger(pid) || pid<=0 || !Number.isInteger(port) || !browserAccessiblePort(port))
    throw ownershipError();
  return {pid,port,executable:identity.executable,directory:identity.directory};
}

// Keep command lines, potentially containing local credentials, in the OS
// query. Return only numeric identities to the editor.
const windowsEndpoint = String.raw`
$ErrorActionPreference='Stop'
function Get-RecorderEndpoint($core) {
  $same = $core.ExecutablePath -eq $env:CAIBO_CORE_EXE
  if ([string]::IsNullOrWhiteSpace($core.CommandLine)) {
    if ($same -or !$core.ExecutablePath) { throw 'Recorder ownership unavailable' }
    return
  }
  $line = $core.CommandLine.Trim()
  $directory = $env:CAIBO_CORE_DIRECTORY
  $comparison = [StringComparison]::OrdinalIgnoreCase
  if (!$line.EndsWith(' "'+$directory+'"',$comparison) -and !$line.EndsWith(' '+$directory,$comparison)) { return }
  if (!$same) { throw 'Recorder directory already in use' }
  $bind = [regex]::Matches($line,'(?:^|\s)--http-bind\s+"?http://127\.0\.0\.1:(\d+)"?(?=\s|$)')
  if ($bind.Count -ne 1) { throw 'Recorder endpoint unavailable' }
  @{pid=[int]$core.ProcessId;port=[int]$bind[0].Groups[1].Value}
}
`;

export const windowsCoreQuery = windowsEndpoint + `
$cores=@(Get-CimInstance Win32_Process -Filter "Name = '${recorderExecutable('win32')}'" |
  ForEach-Object { Get-RecorderEndpoint $_ })
ConvertTo-Json -InputObject $cores -Compress`;

export const windowsCoreStop = windowsEndpoint + `
$core = Get-CimInstance Win32_Process -Filter ('ProcessId = '+$env:CAIBO_STOP_PID)
if (!$core) { exit 0 }
$owner = Get-RecorderEndpoint $core
if (!$owner -or ($env:CAIBO_STOP_PORT -and $owner.port -ne [int]$env:CAIBO_STOP_PORT)) { exit 2 }
$process = [Diagnostics.Process]::GetProcessById([int]$env:CAIBO_STOP_PID)
$null = $process.Handle
# Repeat identity checks while holding the process handle, before stopping.
$current = Get-CimInstance Win32_Process -Filter ('ProcessId = '+$env:CAIBO_STOP_PID)
if (!$current) { exit 0 }
if ($current.CreationDate -ne $core.CreationDate -or $current.CommandLine -cne $core.CommandLine -or
    $current.ExecutablePath -ne $core.ExecutablePath) { exit 2 }
$process.Kill()
if (!$process.WaitForExit(5000)) { exit 3 }
`;

export async function findOwnedCore({executable,directory}){
  const identity={executable,directory};
  try {
    if(process.platform==='darwin'){
      const {stdout}=await macProcessInfo(['-axo','pid=,comm='],{maxBuffer:4*1024*1024});
      const found=[];
      for(const line of stdout.split('\n')){
        const match=/^\s*(\d+)\s+(.+)$/.exec(line);
        const candidate=match?.[2];
        if(!candidate || path.basename(candidate)!==path.basename(executable))continue;
        const core=await macOwnedCore(Number(match[1]),{executable:candidate,directory},true);
        // Another installation may still be writing to the very same folder.
        // It is neither ours to control nor safe to start a second writer.
        if(core && candidate!==executable)throw ownershipError();
        if(core)found.push(core);
      }
      return uniqueCore(identity,found);
    }
    if(process.platform!=='win32')return null;
    const {stdout}=await execFileAsync('powershell.exe',['-NoProfile','-NonInteractive','-Command',windowsCoreQuery],{
      windowsHide:true,timeout:10000,env:{...process.env,CAIBO_CORE_EXE:executable,CAIBO_CORE_DIRECTORY:directory},
    });
    return uniqueCore(identity,JSON.parse(stdout));
  } catch {throw ownershipError();}
}
// Stop only the recorded core executable and originals directory. Never kill
// an arbitrary owner of a port or a recycled PID belonging to another app.
export async function stopOwnedCore({pid,port,executable,directory,report}){
  if(!Number.isInteger(pid)||pid<=0)return false;
  if(process.platform==='darwin'){
    return stopMacCore(pid,{
      ...(report?{report}:{}),
      isAlive:target=>{try{process.kill(target,0);return true;}catch(error){return error.code!=='ESRCH';}},
      signal:(target,name)=>process.kill(target,name),
      inspect:async target=>{
        const core=await macOwnedCore(target,{executable,directory});
        if(!core || (port!=null && core.port!==port))return null;
        try{
          // Include launch time and the full original command (including the
          // private credential) in the in-memory comparison, never in logs.
          const {stdout}=await macProcessInfo(['-p',String(target),'-o','lstart=,command=']);
          return stdout.trim()||null;
        }catch{return null;}
      }
    });
  }
  if(process.platform==='win32'){
    return new Promise(resolve=>execFile('powershell.exe',['-NoProfile','-NonInteractive','-Command',windowsCoreStop],{
      windowsHide:true,timeout:15000,env:{...process.env,CAIBO_STOP_PID:String(pid),CAIBO_STOP_PORT:String(port??''),
        CAIBO_CORE_EXE:executable,CAIBO_CORE_DIRECTORY:directory},
    },error=>resolve(!error)));
  }
  if(process.platform==='linux'){
    try{
      const [exe,command]=await Promise.all([fs.readlink(`/proc/${pid}/exe`),fs.readFile(`/proc/${pid}/cmdline`,'utf8')]);
      if(path.resolve(exe)!==path.resolve(executable)||!command.split('\0').includes(directory))return false;
      process.kill(pid,'SIGTERM');return true;
    }catch(error){return error.code==='ENOENT'||error.code==='ESRCH';}
  }
  return false;
}
