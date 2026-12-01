import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Store } from '../server/store.js';
import { Updates } from '../server/updates.js';
import { atomicReplace } from '../server/update-helper.js';
import { beginApplication, recordApplicationFile, saveApplication } from '../server/update-application-cleanup.js';

const nodeName=process.platform==='win32'?'node.exe':'node';
const installer=process.platform==='win32'?'BiliLiveEditor-0.4.10-win-x64-setup.exe':'Caibo-0.4.10-macos-arm64.dmg';
const environment=process.platform==='win32'?'win32':'darwin';
const missing=file=>assert.rejects(fs.access(file),{code:'ENOENT'});
async function fixture(t){
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-apply-cleanup-'));
  const store=new Store(base),updates=new Updates(store,{current:{version:'0.4.10'}});
  const root=await updates.directory();
  const probe=spawn(process.execPath,['-e',''],{stdio:'ignore'}),deadPid=probe.pid;
  await once(probe,'exit');
  t.after(async()=>{await updates.close();store.close();await fs.rm(base,{recursive:true,force:true});});
  async function attempt(){
    const ticket=randomUUID(),directory=path.join(root,'apply-'+ticket);
    await fs.mkdir(directory);
    const record=await beginApplication(store,root,ticket,'0.4.10',environment,'0.4.10-r3');
    for(const name of [nodeName,installer,'request.json','helper.mjs']){
      await fs.writeFile(path.join(directory,name),name);
      await recordApplicationFile(store,record,directory,name);
    }
    record.helperPid=deadPid;record.phase='running';saveApplication(store,record);
    store.setting('update-application',{ticket});
    const status=(value={})=>fs.writeFile(path.join(directory,'status.json'),JSON.stringify({
      status:'error',error:'failed validation',helperPid:deadPid,cleanupTicket:ticket,cleanupReady:true,...value}));
    return {ticket,directory,record,status,file:name=>path.join(directory,name)};
  }
  return {base,store,updates,root,deadPid,attempt};
}

test('two failed attempts retire their own large copies after restart and preserve failure reports',async t=>{
  const f=await fixture(t),a=await f.attempt(),b=await f.attempt();
  for(const work of [a,b]){
    await work.status();
    await fs.writeFile(work.file('installer.log'),'diagnostics');
    await fs.writeFile(work.file('my-note'),'unknown');
  }
  await f.updates.recoverApplication();
  for(const work of [a,b]){
    await missing(work.file(nodeName));await missing(work.file(installer));
    for(const name of ['request.json','helper.mjs','installer.log','my-note','status.json'])await fs.access(work.file(name));
  }
  assert.match(f.updates.error,/failed validation/);
  assert.equal(f.store.setting('update-application'),null);
});

test('terminal proof, idle workspace, original identity and single links are required',async t=>{
  const f=await fixture(t),active=await f.attempt(),mount=await f.attempt(),rollback=await f.attempt(),changed=await f.attempt();
  active.record.helperPid=process.pid;saveApplication(f.store,active.record);
  await active.status({helperPid:process.pid});
  await mount.status();await fs.mkdir(mount.file('mount'));await fs.writeFile(mount.file('mount/keep'),'mounted');
  await rollback.status({cleanupReady:false});
  await changed.status({status:'done'});
  await fs.unlink(changed.file(nodeName));await fs.writeFile(changed.file(nodeName),'replacement');
  await fs.link(changed.file(installer),path.join(f.base,'other-link'));
  await fs.writeFile(changed.file('unknown.txt'),'unknown');
  await f.updates.recoverApplication();
  for(const work of [active,mount,rollback])for(const name of [nodeName,installer])await fs.access(work.file(name));
  assert.equal(await fs.readFile(mount.file('mount/keep'),'utf8'),'mounted');
  assert.equal(await fs.readFile(changed.file(nodeName),'utf8'),'replacement');
  for(const name of [installer,'unknown.txt'])await fs.access(changed.file(name));
  await missing(changed.file('request.json'));
});

test('busy work postpones cleanup and NTFS-style lock failures retry on a fresh instance',async t=>{
  const f=await fixture(t),work=await f.attempt();await work.status();
  let busy=true;f.updates.activity=()=>({updateBusy:busy});
  await f.updates.recoverApplication();
  await fs.access(work.file(nodeName));
  busy=false;
  const unlink=fs.unlink.bind(fs),mock=t.mock.method(fs,'unlink',file=>{
    if(file===work.file(installer))throw Object.assign(new Error('locked'),{code:'EBUSY'});
    return unlink(file);
  });
  await f.updates.recoverApplication();mock.mock.restore();
  await missing(work.file(nodeName));await fs.access(work.file(installer));
  const next=new Updates(f.store,{current:{version:'0.4.10'}});
  try{await next.recoverApplication();}finally{await next.close();}
  await missing(work.file(installer));await fs.access(work.file('status.json'));
});

test('missing or replaced stopped transactions and dead pre-spawn owners release only the global ticket',async t=>{
  const f=await fixture(t);
  for(const situation of ['missing','replaced','launching']){
    const work=await f.attempt();
    if(situation==='launching'){
      work.record.phase='launching';work.record.ownerPid=f.deadPid;delete work.record.helperPid;saveApplication(f.store,work.record);
    }else{
      await fs.rename(work.directory,work.directory+'-moved');
      if(situation==='replaced'){await fs.mkdir(work.directory);await fs.writeFile(work.file(nodeName),'foreign');}
    }
    await f.updates.recoverApplication();
    assert.equal(f.store.setting('update-application'),null);
    assert.equal(f.store.setting('update-apply-files:'+work.ticket)?.ticket,work.ticket);
    if(situation==='replaced')assert.equal(await fs.readFile(work.file(nodeName),'utf8'),'foreign');
    if(situation==='launching')await fs.access(work.file(installer));
  }
});

test('legacy ticket without file identities closes on terminal status and deletes no files',async t=>{
  const f=await fixture(t),work=await f.attempt();
  f.store.run('DELETE FROM settings WHERE key=?','update-apply-files:'+work.ticket);
  await work.status({status:'done',cleanupReady:undefined,cleanupTicket:undefined});
  await f.updates.recoverApplication();
  assert.equal(f.store.setting('update-application'),null);
  for(const name of [nodeName,installer,'status.json'])await fs.access(work.file(name));
});

test('legacy helper with no status and an exited backend has a bounded recovery window',async t=>{
  const f=await fixture(t),work=await f.attempt();
  f.store.run('DELETE FROM settings WHERE key=?','update-apply-files:'+work.ticket);
  await fs.writeFile(work.file('request.json'),JSON.stringify({backendPid:f.deadPid}));
  await f.updates.recoverApplication();
  assert.equal(f.store.setting('update-application')?.ticket,work.ticket);
  f.updates.applicationPolls=39;
  await f.updates.recoverApplication();
  assert.equal(f.store.setting('update-application'),null);
  await fs.access(work.file(installer));
});

test('rollback after validation failure preserves both the staged installation and a replacement backup',async t=>{
  const f=await fixture(t);
  const app=path.join(f.base,'app'),stage=path.join(f.base,'stage'),backup=path.join(f.base,'backup');
  await fs.mkdir(app);await fs.mkdir(stage);
  await fs.writeFile(path.join(app,'version'),'old');await fs.writeFile(path.join(stage,'version'),'new');
  await assert.rejects(atomicReplace(app,stage,backup,{validate:async()=>{
    await fs.rename(backup,backup+'-old');await fs.mkdir(backup);await fs.writeFile(path.join(backup,'other'),'foreign');
    throw new Error('failed validation');
  }}),/回退副本已改变/);
  assert.equal(await fs.readFile(path.join(app,'version'),'utf8'),'new');
  assert.equal(await fs.readFile(path.join(backup+'-old','version'),'utf8'),'old');
  assert.equal(await fs.readFile(path.join(backup,'other'),'utf8'),'foreign');
});

test('standalone helper requires a parent permit before touching the installer', {skip:!['darwin','win32'].includes(process.platform)}, async t=>{
  const f=await fixture(t),work=await f.attempt();
  const request={schema:1,platform:process.platform,cleanupTicket:work.ticket,target:f.base,guiPid:process.pid,backendPid:process.pid,
    version:'0.4.10',revision:3,sha256:'0'.repeat(64),package:work.file(installer)};
  await fs.copyFile(fileURLToPath(new URL('../server/update-helper.js',import.meta.url)),work.file('helper.mjs'));
  await fs.writeFile(work.file('request.json'),JSON.stringify(request));
  for(const permit of ['',work.ticket+'\n']){
    const child=spawn(process.execPath,[work.file('helper.mjs'),work.file('request.json')],{stdio:['pipe','ignore','ignore']});
    const exited=once(child,'exit');child.stdin.end(permit);assert.equal((await exited)[0],0);
    const status=JSON.parse(await fs.readFile(work.file('status.json'),'utf8'));
    assert.equal(status.cleanupReady,true);assert.equal(status.helperPid,child.pid);
    assert.match(status.error,permit?/校验失败/:/启动确认/);
  }
});
