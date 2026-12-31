import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { availableLocalPort, findOwnedCore, stopOwnedCore } from './local-endpoint.js';
import { alive } from './service-runtime.js';
import { BilibiliRooms } from './bilibili-rooms.js';
import { activeCapture, uncertain } from './bili-capture-channel.js';
import { CaptureClient } from './bili-capture-client.js';
import { recorderExecutable } from './recorder-runtime.js';
import { hasRecordingSpace } from './recording-disk-space.js';

const CHAT_ONLY_CONFIG={
  optionalRecordDanmaku:{hasValue:true,value:true},
  optionalRecordDanmakuSuperChat:{hasValue:true,value:true},
  optionalRecordDanmakuGift:{hasValue:true,value:true},
  optionalRecordDanmakuGuard:{hasValue:true,value:true}
};

// The native control protocol and process belong exclusively to Bilibili.
// Reconnection decides *when* to invoke these operations in bilibili-recorder.
export class BilibiliCore {
  constructor(store,{executable,ffmpeg,bilibiliEngine='legacy',port=bilibiliEngine==='caibo'?0:17861,editorPort=17860,lifecycle={},credentials,policy}={}) {
    this.bilibiliEngine=bilibiliEngine;
    this.ffmpeg=ffmpeg;
    this.store=store;this.executable=executable;this.port=port;this.editorPort=editorPort;
    this.credentials=credentials;this.credentialStatus={applied:false,error:''};
    this.policy=policy;
    this.roomState=new BilibiliRooms(store);
    this.directory=path.join(store.root,'originals');this.rooms=this.roomState.snapshot();this.online=false;this.error='';this.log='';
    this.secret=store.setting('recorder-secret')||randomBytes(24).toString('hex');store.setting('recorder-secret',this.secret);
    this.webhookSecret=store.setting('webhook-secret')||randomBytes(24).toString('hex');store.setting('webhook-secret',this.webhookSecret);
    store.diagnostics?.protectSecret(this.secret);store.diagnostics?.protectSecret(this.webhookSecret);
    this.pollBusy=false;this.process=null;this.childRunning=false;this.closed=false;this.monitoring=false;this.starting=null;
    this.failures=0;this.retryAt=0;this.shutdown=new AbortController();
    this.lifecycle={fetch,spawn,now:Date.now,isAlive:alive,availablePort:availableLocalPort,findOwned:findOwnedCore,stopProcess:stopOwnedCore,hasRecordingSpace,healthMs:2000,retryMs:1000,maxRetryMs:30000,startupMs:30000,startupPollMs:250,requestMs:10000,...lifecycle};
    this.automaticPort=port===0;this.ownedEndpoint=null;this.quitting=false;
    // Keep publishing the receipt for older desktops. A cached PID can be
    // recycled, so never send credentials to its old port before discovery.
  }
  assertOpen(){if(this.closed){const error=new Error('录制监控已关闭。');error.code='RECORDER_CLOSED';throw error;}}
  async api(route,body,method=body===undefined?'GET':'POST') {
    this.assertOpen();
    if (this.capture) return this.capture.request(route,body,method);
    if (this.ownedEndpoint?.engine==='caibo' || this.bilibiliEngine==='caibo' && !this.ownedEndpoint) throw uncertain();
    let response;
    try{response=await this.lifecycle.fetch(`http://127.0.0.1:${this.port}/api/${route}`,{method,headers:{'Content-Type':'application/json',Authorization:`Basic ${Buffer.from('editor:'+this.secret).toString('base64')}`},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(this.lifecycle.requestMs)])});}
    catch(cause){
      this.assertOpen();const error=new Error(cause.name==='TimeoutError'?'录制核心连接超时，正在尝试恢复。':'录制核心暂时无法连接，正在尝试恢复。',{cause});
      error.connectionRefused=cause.code==='ECONNREFUSED'||cause.cause?.code==='ECONNREFUSED';throw error;
    }
    this.assertOpen();
    if(!response.ok){const error=new Error(response.status===401||response.status===403?'录制核心鉴权失败，正在自动重连。':`录制核心请求失败：${response.status}`);error.coreStatus=response.status;throw error;}
    const text=await response.text();this.assertOpen();return text?JSON.parse(text):null;
  }
  async pause(ms){
    if(this.closed)return;
    await new Promise(resolve=>{
      const done=()=>{clearTimeout(timer);this.shutdown.signal.removeEventListener('abort',done);resolve();};
      const timer=setTimeout(done,ms);this.shutdown.signal.addEventListener('abort',done,{once:true});
    });
  }
  async connectCore() {
    this.assertOpen();
    if (!['legacy','caibo'].includes(this.bilibiliEngine)) throw Error('未识别的 B 站录制引擎。');
    const selected=this.bilibiliEngine==='caibo';
    if(!this.executable && !selected)throw new Error('未配置录制核心，请检查程序组件是否完整。');
    if (selected && !this.automaticPort) throw Error('独立录制进程请使用自动端口。');
    await fs.mkdir(this.directory,{recursive:true});
    this.assertOpen();
    const owner=activeCapture(this.store.root);
    if (owner && (!this.automaticPort || this.childRunning)) throw uncertain();
    if(this.automaticPort && !this.childRunning) {
      const identity={executable:this.executable||path.join(this.store.root,recorderExecutable()),directory:this.directory};
      const found=await this.lifecycle.findOwned(identity);
      this.assertOpen();
      if (found && owner) throw uncertain();
      // A live writer always wins over the next cold-start preference. Never
      // start the other implementation after a timeout or an ambiguous probe.
      this.capture?.close();
      this.capture=null;
      if (owner || selected && !found) {
        this.capture=await CaptureClient.attach(this,owner);
        this.ownedEndpoint=this.capture.owner;
        this.port=this.ownedEndpoint.port;
        this.store.diagnostics?.record('B站录制核心',owner?'已接管独立录制进程。':'已启动独立录制进程。');
        await this.applyCredentials();
        return;
      }
      if (found) {
        if (selected) this.store.diagnostics?.record('B站录制核心','检测到兼容核心已经在运行，继续沿用至正常退出。');
        this.ownedEndpoint=found;
        this.port=found.port;
        this.store.setting('recorder-endpoint',found);
      } else {
        this.ownedEndpoint=null;
        this.port=0;
        if (this.store.setting('recorder-endpoint')) this.store.setting('recorder-endpoint',null);
        await this.launchCore();
      }
    }
    try{await this.api('room');}catch(error){
      this.assertOpen();
      // A listening but unauthorized/unresponsive core must never cause a second writer.
      if(!error.connectionRefused)throw error;
      if(!this.childRunning&&!(this.automaticPort&&this.ownedEndpoint&&this.lifecycle.isAlive(this.ownedEndpoint.pid)))await this.launchCore();
      const deadline=this.lifecycle.now()+this.lifecycle.startupMs;
      while(true){
        this.assertOpen();
        if(!this.childRunning&&this.childFailure)throw this.childFailure;
        try{await this.api('room');break;}catch(probeError){
          this.assertOpen();if(probeError.coreStatus||this.lifecycle.now()>=deadline)throw probeError;
          await this.pause(this.lifecycle.startupPollMs);
        }
      }
    }
    this.assertOpen();
    await this.applyCredentials();
    await this.api('config/global',{
      optionalWebHookUrlsV2:{hasValue:true,value:`http://127.0.0.1:${this.editorPort}/internal/recorder-event?token=${this.webhookSecret}`},
      ...CHAT_ONLY_CONFIG,
      optionalRecordDanmakuFlushInterval:{hasValue:true,value:0},optionalCuttingMode:{hasValue:true,value:0},
      optionalRecordingQuality:{hasValue:true,value:'avc10000,avc400,avc250,avc150,avc80,avc*'}
    });
  }

  configureRoom(id) {
    if (this.capture) return; // The independent writer owns a fixed XML recording policy.
    return this.api(`room/${id}/config`, CHAT_ONLY_CONFIG);
  }
  applyCredentials(){
    if(!this.credentials)return Promise.resolve();
    const operation=(this.credentialPending||Promise.resolve()).catch(()=>{}).then(async()=>{
      const cookie=this.credentials.get('bilibili');
      try{const result=await this.api('credentials/cookie',{cookie});
        if(result?.supported!==true||result.configured!==!!cookie)throw new Error('Unsupported runtime credentials');
        this.credentialStatus={applied:!!cookie,error:''};this.credentialRetry=false;
      }catch(error){
        const wasApplied=this.credentialStatus.applied;
        this.credentialStatus={applied:wasApplied,error:cookie?(error.coreStatus===404?'当前录制核心尚不支持安全登录态，请使用配套的新核心。':'Cookie 已安全保存，等待录制核心连接后应用。'):wasApplied?'本机保存已删除，等待核心连接后清除运行中的登录态。':''};
        this.credentialRetry=true;this.credentialRetryAt=this.lifecycle.now()+30000;
      }
    });
    this.credentialPending=operation;
    return operation.finally(()=>{if(this.credentialPending===operation)this.credentialPending=null;});
  }
  async launchCore(){
      // A migrated writer can exit between discovery and the first request.
      // Recheck ownership on the next poll instead of reviving its old host.
      if (this.bilibiliEngine!=='legacy') throw uncertain();
      try{await fs.access(this.executable);}catch{
        throw new Error('找不到录制核心。请完整解压发布包并保留 runtime/recorder，或通过 RECORDER_PATH 指定录制核心。');
      }
      this.assertOpen();this.childFailure=null;this.coreStopReason='';
      await this.roomState.prepareLaunch(this.directory,()=>this.assertOpen());
      this.assertOpen();
      if(this.automaticPort){this.port=await this.lifecycle.availablePort();this.assertOpen();}
      const env = {
        ...process.env, BREC_SKIP_DISABLE_QUICK_EDIT:'1', BILILIVERECORDER_DISABLE_FILE_LOG:'1', BREC_EPHEMERAL_AUTH:'1',
        BREC_HLS_ENDPOINT:`http://127.0.0.1:${this.editorPort}/internal/recorder-hls`,
        BREC_HLS_TOKEN:this.webhookSecret,
        CAIBO_RECORDING_LATCH_DIR:this.roomState.diskLatch.directory,
        ...(process.platform==='darwin'&&process.env.EDITOR_DESKTOP_MANAGED==='1'?{CAIBO_MEASURE_BILIBILI_OPENING:'1'}:{}),
        ...(this.policy ? {CAIBO_RECORDING_POLICY_FILE:this.policy.coreFile} : {}),
      };
      const child=this.lifecycle.spawn(this.executable,['run','--http-bind',`http://127.0.0.1:${this.port}`,'--http-basic-user','editor','--http-basic-pass',this.secret,'--enable-file-browser','false',this.directory],{windowsHide:true,detached:true,stdio:['ignore','pipe','pipe'],env});
      this.store.diagnostics?.attach(child.stdout,'B站核心输出');this.store.diagnostics?.attach(child.stderr,'B站核心错误');
      // Always drain the pipes, including embedded/test users without diagnostics.
      if(!this.store.diagnostics){child.stdout?.resume();child.stderr?.resume();}
      this.process=child;this.childRunning=!!child.pid;
      if(this.automaticPort&&child.pid){this.ownedEndpoint={pid:child.pid,port:this.port,executable:this.executable,directory:this.directory};this.store.setting('recorder-endpoint',this.ownedEndpoint);}
      child.on('error',e=>{
        if(this.closed||this.process!==child)return;
        if(!child.pid)this.childRunning=false;
        this.childFailure=new Error(`录制核心无法启动：${e.message}。请检查运行组件是否完整。`);
        if(!this.starting)this.failed(this.childFailure);
      });
      child.on('exit',(code,signal)=>{
        if(this.closed||this.process!==child)return;
        const expected=!!this.coreStopReason;
        this.childRunning=false;this.online=false;
        this.store.diagnostics?.record('B站录制核心退出',JSON.stringify({pid:child.pid,code,signal:signal??null,expected,reason:this.coreStopReason||'非主动退出'}),
          {level:expected&&(code===0||signal==='SIGINT')?'信息':'警告',important:true});
        if(expected){this.childFailure=null;return;}
        this.childFailure=new Error(`录制核心已退出 (${signal||code})，正在尝试恢复。`);
        if(!this.starting)this.failed(this.childFailure);
      });
      child.unref();
  }
  // A missing or untrusted connection is not proof that an external
  // recorder has stopped. In particular, never tell the updater it is idle.
  captureRunning() {
    return !!activeCapture(this.store.root);
  }
  async stopCore(endpoint,reason){
    if (endpoint.engine==='caibo') {
      if (this.capture?.owner!==endpoint) throw uncertain();
      const owner=activeCapture(this.store.root);
      if (!owner) return !this.lifecycle.isAlive(endpoint.pid);
      if (owner.instance!==endpoint.instance || owner.pid!==endpoint.pid) throw uncertain();
      if (this.capture.socket.destroyed) {
        // A user-confirmed exit may race a lost control connection. Only
        // reattach to the verified existing process. Never launch on exit.
        this.capture=await CaptureClient.attach(this,owner);
        this.ownedEndpoint=owner;
      }
      const client=this.capture;
      this.store.diagnostics?.record('录制核心停止请求',JSON.stringify({engine:'caibo',pid:endpoint.pid,reason}),{important:true});
      const stopped=await client.stop();
      if (stopped) this.store.diagnostics?.record('B站录制核心退出',JSON.stringify({
        engine:'caibo',pid:endpoint.pid,code:client.child?.exitCode??null,signal:client.child?.signalCode??null,
        expected:true,reason,reattached:!client.child,
      }),{important:true});
      return stopped;
    }
    this.coreStopReason=reason;
    this.store.diagnostics?.record('录制核心停止请求',JSON.stringify({pid:endpoint.pid,reason}),{important:true});
    try{
      const stopped=await this.lifecycle.stopProcess({...endpoint,report:event=>{
        const normal=event.stage==='SIGINT'&&['sent','exited'].includes(event.outcome);
        this.store.diagnostics?.record('录制核心退出',JSON.stringify({...event,reason}),{level:normal?'信息':'警告',important:true});
      }});
      if(!stopped)this.coreStopReason='';
      return stopped;
    }catch(error){this.coreStopReason='';throw error;}
  }
  close(){
    this.closed=true;this.monitoring=false;clearTimeout(this.timer);this.timer=null;this.shutdown.abort();
    // Only monitoring stops. The independent core keeps recording across editor restarts.
    this.capture?.close();
    this.process?.unref();
  }
}
