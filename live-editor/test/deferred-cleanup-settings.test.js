import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createApp,fetch} from './helpers/authenticated-app.js';
import {saveDeferredCleanup} from '../server/deferred-cleanup.js';

test('设置按素材展示持久补清状态，可单独停止，重启仍保留其余任务和原文件', async t => {
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-deferred-settings-'));
  let app;
  t.after(async()=>{await app?.close();await fs.rm(base,{recursive:true,force:true});});
  async function open() {
    app=await createApp({data:path.join(base,'data'),port:0,noRecorder:true,automaticClean:false,
      compact:false,preparation:false,updatesAutoCheck:false,ffmpeg:process.execPath,ffprobe:process.execPath});
    app.deletionMaintenance.next=Infinity;
    await app.startupRecovery;
    await app.deletionMaintenance.running;
  }
  async function state(){
    const response=await fetch(app.runtime.origin+'/api/state');
    assert.equal(response.status,200);
    return (await response.json()).deferredCleanup;
  }
  const stop=async(session,confirmed)=>fetch(app.runtime.origin+'/api/sessions/'+session+'/stop-deferred-cleanup',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({confirmed}),
  });
  await open();
  assert.deepEqual(await state(),{count:0,groups:[],busyReason:''});
  // While recording, an offline volume stays queued and its status is still visible.
  app.store.createSession({id:'live',status:'recording'});
  const originals=path.join(base,'originals');
  await fs.mkdir(originals,{recursive:true});
  const file=path.join(originals,'keep.flv');
  await fs.writeFile(file,'kept');
  const stat=await fs.stat(file,{bigint:true});
  const directory=await fs.stat(base,{bigint:true});
  const entry={file,root:originals,...Object.fromEntries(
    ['dev','ino','size','mtimeNs','birthtimeNs'].map(key=>[key,String(stat[key])]))};
  for(const session of ['first','second']){
    saveDeferredCleanup(app.store,session,[{session,title:'同名场次',created:'2026-01-01',
      confirmed:'2026-01-02',root:base,device:entry.dev,inode:String(directory.ino),local:false,entry}]);
  }
  const before=await state();
  assert.equal(before.count,2);
  assert.deepEqual(before.groups.map(g=>[g.session,g.title,g.count]),[['first','同名场次',1],['second','同名场次',1]]);
  assert.ok(before.busyReason);
  assert.equal((await stop('first',false)).status,400);
  assert.equal((await state()).count,2);
  assert.deepEqual(await (await stop('first',true)).json(),{stopped:1});
  assert.deepEqual(await (await stop('first',true)).json(),{stopped:0});
  await app.close();app=undefined;
  await open();
  assert.deepEqual((await state()).groups.map(g=>g.session),['second']);
  assert.equal(await fs.readFile(file,'utf8'),'kept');
});
