import test from 'node:test';
import {writeRecordedSource,writeRecordedChunk} from './helpers/recorded-source.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp,fetch} from './helpers/authenticated-app.js';
import {DeletionControl,DELETION_FAILED} from '../server/deletion-control.js';
import {deletionWork} from '../server/deletion-work.js';

const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function until(check){for(let n=0;n<200;n++){if(check())return;await delay(10);}assert.fail('deletion did not settle');}
async function application(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-delete-timeout-'));
  const app=await createApp({data:root,port:0,noRecorder:true,preparation:false,compact:false,deletionIdleMs:5000,deletionRetryMs:20,ffmpeg:'not-launched',ffprobe:'not-launched'});
  // This suite injects the stalled resource and unlink operations. Keep real
  // local file/DB checks, without starting PowerShell or diskutil for each attempt.
  app.store.readCleanupVolume=async()=>null;
  app.ingestor.stop();
  t.after(async()=>{await app.close();assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('caibo-delete-timeout-'));await fs.rm(root,{recursive:true,force:true});});
  return app;
}
async function material(app,{chunks=1}={}){
  const session=app.store.createSession({status:'finished',room:42}),original=path.join(app.root,'originals',session.id+'.flv');
  const source=await writeRecordedSource(app.store,session,original,{video:'original',xml:'<i/>'});
  const folder=path.join(app.root,'chunks',source.id);await fs.mkdir(folder,{recursive:true});
  for(let n=0;n<chunks;n++)await writeRecordedChunk(app.store,source,n,path.join(folder,String(n).padStart(8,'0')+'.flvpart'),'chunk');
  return {session,original,source,folder};
}
const remove=(app,id,options={})=>fetch(app.runtime.origin+`/api/sessions/${id}/delete`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{"confirmed":true}',...options});

test('无进展时退出等待，后续进展不能重新激活已停止的删除',async()=>{
  const control=new DeletionControl({idleMs:30});
  try{await assert.rejects(control.wait(delay(80)),{code:'DELETION_STOPPED',message:DELETION_FAILED});assert.throws(()=>control.progress(),{code:'DELETION_STOPPED'});await delay(80);}
  finally{control.close();}
});

test('正常清理持续有进展，总耗时超过空闲上限仍可完成',async()=>{
  const control=new DeletionControl({idleMs:150});
  try{for(let n=0;n<4;n++)await control.wait(delay(60));assert.equal(control.signal.aborted,false);}
  finally{control.close();}
});

test('取消后不再安排下一批，已开始的操作结束前不释放删除任务',async()=>{
  const control=new DeletionControl({idleMs:5000}),hold=deferred(),entered=deferred(),started=[];
  const task=deletionWork([0,1,2,3],async index=>{started.push(index);if(started.length===2)entered.resolve();await hold.promise;},2,{control});
  try{
    await entered.promise;control.stop();await assert.rejects(control.respond(task),{code:'DELETION_STOPPED'});
    let settled=false;const observed=task.catch(error=>{settled=true;return error;});await delay(20);assert.equal(settled,false);assert.deepEqual(started,[0,1]);
    hold.resolve();assert.equal((await observed).code,'DELETION_STOPPED');assert.deepEqual(started,[0,1]);
  }finally{hold.resolve();await task.catch(()=>{});control.close();}
});

test('确认后立即受理并阻止新读取，资源卡住时界面可继续操作，释放后自动恢复',async t=>{
  const app=await application(t),f=await material(app),other=await material(app),hold=deferred();
  const previous=app.waveform.cancelSession.bind(app.waveform);
  const seen=[];
  app.waveform.cancelSession=id=>{seen.push('waveform');return id===f.session.id?hold.promise:previous(id);};
  const cancel=app.media.cancelPreviews.bind(app.media);
  app.media.cancelPreviews=id=>{seen.push('preview');return cancel(id);};
  try{
    const response=await fetch(app.runtime.origin+`/api/sessions/${f.session.id}/delete`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({confirmed:true,background:true})});
    assert.equal(response.status,202);assert.equal((await response.json()).accepted,true);
    assert.deepEqual(seen.slice(0,2),['waveform','preview']);
    assert.equal(app.store.session(f.session.id),undefined);
    assert.ok(app.store.pendingCleanup().find(row=>row.id===f.session.id));
    await assert.rejects(app.media.probeSource(f.source),/删除/);
    await assert.rejects(app.media.enqueue(f.session.id,{}),/删除/);
    const task=app.deletingSessions.tasks.get(f.session.id);
    task.control.idleMs=75;task.control.progress();
    await until(()=>task.control.signal.aborted);
    assert.equal(app.snapshot().deletions.find(row=>row.id===f.session.id).phase,'waiting');
    assert.ok(await fs.stat(f.original));
    assert.equal((await remove(app,other.session.id)).status,200);
    hold.resolve();assert.equal((await task.done).ok,true);
    await assert.rejects(fs.stat(f.original),{code:'ENOENT'});
  }finally{hold.resolve();app.waveform.cancelSession=previous;}
});

test('断开或重复提交不取消已确认任务，不启动重叠删除',{timeout:15000},async t=>{
  const app=await application(t),f=await material(app),hold=deferred();
  const previous=app.waveform.cancelSession.bind(app.waveform);let calls=0;
  app.waveform.cancelSession=()=>{calls++;return hold.promise;};
  try{
    app.deletingSessions.idleMs=150;
    const task=app.deletingSessions.start(f.session.id);
    assert.equal(app.deletingSessions.start(f.session.id),task);
    assert.equal(calls,1);
    const {signal}=task.control;
    if(!signal.aborted)await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    assert.equal(app.deletingSessions.has(f.session.id),true);
    // Only the stalled first attempt uses the short test deadline.
    app.deletingSessions.idleMs=5000;
    assert.ok(await fs.stat(f.original));hold.resolve();
    assert.equal((await task.done).ok,true);
    assert.equal(task.attempt,2);
    assert.equal(app.store.get('SELECT id FROM sessions WHERE id=?',f.session.id),undefined);
    assert.equal(app.store.pendingCleanup().length,0);
  }finally{hold.resolve();app.waveform.cancelSession=previous;}
});

test('文件操作超时仍持锁，旧 unlink 结束后自动重试，成片及其他素材不受影响',async t=>{
  const app=await application(t),f=await material(app,{chunks:20}),other=await material(app),hold=deferred(),unlink=fs.unlink;
  // Arm the short stall deadline only after the intended unlink batch starts.
  let started=0,active=0,peak=0;
  const exported=path.join(app.root,'exports','clean.mp4');await fs.mkdir(path.dirname(exported),{recursive:true});await fs.writeFile(exported,'completed export');
  app.store.run('INSERT INTO jobs(id,session,status,mode,file,data) VALUES(?,?,?,?,?,?)','saved',f.session.id,'done','clean',exported,'{}');
  fs.unlink=async file=>{if(path.dirname(String(file))===f.folder){started++;active++;peak=Math.max(peak,active);await hold.promise;try{return await unlink(file);}finally{active--;}}return unlink(file);};
  try{
    const responsePending=remove(app,f.session.id);
    await until(()=>started===8);
    const task=app.deletingSessions.tasks.get(f.session.id),{control}=task;
    control.idleMs=30;control.progress();
    const response=await responsePending;assert.equal(response.status,408);
    assert.equal(started,8);assert.equal(app.store.deletions.has(f.session.id),true);
    assert.equal((await remove(app,f.session.id)).status,400);
    assert.equal((await remove(app,other.session.id)).status,200);
    assert.ok(await fs.stat(exported));hold.resolve();
    assert.equal((await task.done).ok,true);
    assert.equal(app.store.get('SELECT id FROM sessions WHERE id=?',f.session.id),undefined);
    assert.equal(started,20);assert.equal(peak,8);assert.equal(active,0);
    await assert.rejects(fs.stat(f.folder),{code:'ENOENT'});assert.ok(await fs.stat(exported));
    assert.equal(app.store.get('SELECT session FROM jobs WHERE id=?','saved').session,null);
  }finally{hold.resolve();fs.unlink=unlink;await until(()=>app.snapshot().deletions.length===0);}
});

test('历史超时失败记录在同一进程自动维护重试，无需退出重开',async t=>{
  const app=await application(t),f=await material(app);
  app.store.confirmDeletion(f.session.id);
  app.store.run('UPDATE sessions SET purge_error=? WHERE id=?',DELETION_FAILED,f.session.id);
  app.deletionMaintenance.next=0;await app.deletionMaintenance.tick();
  assert.equal(app.store.get('SELECT id FROM sessions WHERE id=?',f.session.id),undefined);
  await assert.rejects(fs.stat(f.original),{code:'ENOENT'});
});

test('HTTP 重试只恢复已确认的清理，释放占用后可在原进程结束',async t=>{
  const app=await application(t),f=await material(app),other=await material(app);
  const url=id=>`http://127.0.0.1:${app.port}/api/sessions/${id}/retry-cleanup`;
  const request=id=>fetch(url(id),{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  const untouched=await request(other.session.id);
  assert.equal(untouched.status,202);
  assert.equal((await untouched.json()).pending,false);
  const unlink=fs.unlink.bind(fs),blocked=t.mock.method(fs,'unlink',async file=>{
    if(file===f.original)throw Object.assign(Error('busy'),{code:'EBUSY'});
    return unlink(file);
  });
  try {
    await assert.rejects(app.deletingSessions.start(f.session.id).done,/EBUSY/);
    assert.equal(app.store.pendingCleanup().length,1);
  }finally{blocked.mock.restore();}
  assert.equal((await request(f.session.id)).status,202);
  await until(()=>!app.store.pendingCleanup().length);
  await fs.stat(other.original);
});

test('三条旧任务等原盘时，只结束用户明确选择的那一条，文件和导出全部保留',async t=>{
  const app=await application(t);
  app.deletionMaintenance.next=Infinity;
  app.deletingSessions.idleMs=5000;
  const fixtures=[];
  const origin=app.runtime.origin;
  const post=(id,action,input)=>fetch(origin+'/api/sessions/'+id+'/'+action,{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});
  const state=async()=>(await fetch(origin+'/api/state')).json();
  for(let i=0;i<3;i++){
    const f=await material(app);
    fixtures.push(f);
    app.store.confirmDeletion(f.session.id);
    const stat=await fs.stat(f.original,{bigint:true});
    const oldDev=String(stat.dev+1n);
    const plan={storageIdentity:[oldDev,app.store.cleanupStorage[1]],directories:[],files:[
      {root:path.dirname(f.original),file:f.original,dev:oldDev,ino:String(stat.ino),size:String(stat.size),
        mtimeNs:String(stat.mtimeNs),birthtimeNs:String(stat.birthtimeNs)}]};
    app.store.run('UPDATE sessions SET title=?,purge_plan=? WHERE id=?','一起来开手机店',JSON.stringify(plan),f.session.id);
    assert.equal((await post(f.session.id,'retry-cleanup',{})).status,202);
    await until(()=>!app.deletingSessions.has(f.session.id));
  }
  const before=await state();
  assert.equal(before.pendingCleanup.length,3);
  assert.ok(before.pendingCleanup.every(row=>row.canFinishWithoutFiles));
  const chosen=fixtures[1],id=chosen.session.id;
  assert.equal((await post(id,'finish-cleanup',{})).status,400);
  const output=path.join(app.root,'kept-export.mp4');
  await fs.writeFile(output,'published video');
  app.store.run("INSERT INTO jobs(id,session,status,file,data) VALUES('kept',?,'done',?,'{}')",id,output);

  const hold=deferred(),remove=app.store.deleteSession;
  app.store.deleteSession=async function(...args){await hold.promise;return remove.apply(this,args);};
  try {
    assert.equal((await post(id,'retry-cleanup',{})).status,202);
    assert.equal((await post(id,'finish-cleanup',{confirmed:true})).status,409);
  } finally {hold.resolve();app.store.deleteSession=remove;}
  await until(()=>!app.deletingSessions.has(id));
  for(let i=0;i<2;i++){
    const res=await post(id,'finish-cleanup',{confirmed:true});
    assert.equal(res.status,200);
    const result=await res.json();
    assert.equal(result.filesPreserved,true);
    assert.equal(result.deletedFiles,0);
    assert.equal(result.freedBytes,0);
  }
  const after=await state();
  assert.deepEqual(new Set(after.pendingCleanup.map(row=>row.id)),new Set([fixtures[0].session.id,fixtures[2].session.id]));
  assert.equal((await(await fetch(origin+'/api/sessions/'+id+'/cleanup-result')).json()).filesPreserved,true);
  for(const f of fixtures){
    assert.equal(await fs.readFile(f.original,'utf8'),'original');
    assert.equal(await fs.readFile(path.join(f.folder,'00000000.flvpart'),'utf8'),'chunk');
  }
  assert.equal(await fs.readFile(output,'utf8'),'published video');
  assert.equal(app.store.get("SELECT session FROM jobs WHERE id='kept'").session,null);
});
