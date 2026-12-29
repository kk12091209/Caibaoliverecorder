import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { delay, alive } from './update-helper.js';
import { beginApplication, cancelApplication, recordApplicationFile, saveApplication } from './update-application-cleanup.js';
export class AutoUpdate{
  constructor({updates,runtime,appRoot,projectRoot,activity,quit}){Object.assign(this,{updates,runtime,appRoot,projectRoot,activity,quit});this.applying=false;}
  async cancel(){await cancelApplication(this.updates.root,this.applicationRecord).catch(()=>{});this.applying=false;this.updates.applying=false;this.updates.store.setting('update-auto-install',null);}
  async apply({target,guiPid}){
    if(this.applying)throw new Error('更新正在安装。');
    this.applying=true;this.updates.applying=true;let root,child,record,preparing=false;
    try{
    if(!Number.isInteger(guiPid)||guiPid<=0||!alive(guiPid)||![...this.runtime.clients.values()].some(client=>client.pid===guiPid))throw new Error('桌面连接已变化。');
    const samePath=(a,b)=>process.platform==='win32'?path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase():path.resolve(a)===path.resolve(b);
    const expected=process.platform==='darwin'?path.resolve(this.appRoot,'../../..'):path.resolve(this.projectRoot);
    if(!target||!['darwin','win32'].includes(process.platform))throw new Error('请在正式安装的桌面软件中更新。');
    if((await fs.lstat(target)).isSymbolicLink())throw new Error('安装位置不能是符号链接。');
    // Foundation represents /private/tmp as /tmp even after resolving URLs.
    // Compare filesystem identities and stage beside the canonical directory.
    const actualTarget=await fs.realpath(target);
    if(!samePath(actualTarget,await fs.realpath(expected)))throw new Error('请在正式安装的桌面软件中更新。');
    target=actualTarget;
    if(this.activity().updateBusy)throw new Error('已有任务开始，请等待任务结束后更新。');
    preparing=true;
    const file=await this.updates.installPath();
    if(!this.applying)throw new Error('更新已取消。');
      if(this.activity().updateBusy)throw new Error('已有任务开始，请等待任务结束后更新。');
      const ticket=randomUUID();root=path.join(this.updates.root,'apply-'+ticket);await fs.mkdir(root,{mode:0o700});
      const {store,candidate}=this.updates;
      record=await beginApplication(store,this.updates.root,ticket,candidate.version,process.platform,candidate.key);
      this.applicationRecord=record;
      if(candidate.delta){
        record.deltaFrom=candidate.delta.from;
        record.deltaHash=candidate.sha256;
        saveApplication(store,record);
        await fs.copyFile(fileURLToPath(new URL('./update-delta.js',import.meta.url)),path.join(root,'delta.mjs'),fs.constants.COPYFILE_EXCL);
        await recordApplicationFile(store,record,root,'delta.mjs');
      }
      const node=path.join(root,process.platform==='win32'?'node.exe':'node');
      await fs.copyFile(process.execPath,node,fs.constants.COPYFILE_EXCL);await fs.chmod(node,0o700);
      await recordApplicationFile(store,record,root,path.basename(node));
      await fs.copyFile(fileURLToPath(new URL('./update-helper.js',import.meta.url)),path.join(root,'helper.mjs'),fs.constants.COPYFILE_EXCL);
      await recordApplicationFile(store,record,root,'helper.mjs');
      const packageFile=path.join(root,path.basename(file));await fs.copyFile(file,packageFile,fs.constants.COPYFILE_EXCL);
      await recordApplicationFile(store,record,root,path.basename(file));
      await fs.writeFile(path.join(root,'request.json'),JSON.stringify({schema:1,cleanupTicket:ticket,platform:process.platform,package:packageFile,target,guiPid,backendPid:process.pid,sha256:this.updates.ready.sha256,version:candidate.version,revision:candidate.revision,delta:candidate.delta}),{mode:0o600,flag:'wx'});
      await recordApplicationFile(store,record,root,'request.json');
      record.phase='launching';saveApplication(store,record);
      this.updates.store.setting('update-application',{ticket});
      child=spawn(node,[path.join(root,'helper.mjs'),path.join(root,'request.json')],{detached:true,stdio:['pipe','ignore','ignore'],windowsHide:true});
      child.stdin.on('error',()=>{}); // A helper which exits early may close the pipe.
      const launch=new Promise((resolve,reject)=>{child.once('error',reject);child.once('spawn',resolve);});await launch;child.unref();
      record.phase='running';record.helperPid=child.pid;saveApplication(store,record);
      child.stdin.end(ticket+'\n');
      const deadline=Date.now()+90000;
      for(;;){
        let result;try{result=JSON.parse(await fs.readFile(path.join(root,'status.json'),'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
        if(result?.status==='error')throw new Error(result.error);
        if(!this.applying)throw new Error('更新已取消。');
        if(result?.status==='ready')break;
        if(Date.now()>deadline||!alive(child.pid))throw new Error('更新准备失败，当前软件和数据保持原样。');await delay(200);
      }
      if(this.activity().updateBusy)throw new Error('已有任务开始，本次更新已取消。');
      preparing=false;
      const decision=await this.quit();if(!decision.quitAccepted)throw new Error('当前有录制任务，请结束后更新。');
      this.updates.store.setting('update-auto-install',null);
      return decision;
    }catch(error){
      child?.stdin?.destroy();
      if(record && !child?.pid){record.phase='abandoned';saveApplication(this.updates.store,record);}
      if(record)await cancelApplication(this.updates.root,record).catch(()=>{});
      const fallback=preparing&&this.applying&&!this.updates.closed&&this.updates.candidate?.delta&&
        !this.activity().updateBusy&&!['ENOSPC','EDQUOT','EROFS','EACCES','EPERM'].includes(error.code);
      this.applying=false;this.updates.applying=false;this.updates.store.setting('update-auto-install',null);
      if(record)void this.updates.recoverApplication().catch(()=>{});
      if(fallback){
        const full=this.updates.useFullPackage();
        this.updates.status='available';
        this.updates.download(full.key);
        // Require a fresh confirmation after a failed installation preflight.
        throw new Error('增量安装检查未通过，正在下载完整安装包。下载完成后请重新确认更新。');
      }
      throw error;
    }
  }
}
