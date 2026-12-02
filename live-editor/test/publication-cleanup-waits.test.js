import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {AutoPost} from '../server/auto-post.js';
import {QuickPublish} from '../server/quick-publish.js';
import {Store} from '../server/store.js';
import {SessionDeletion} from '../server/session-deletion.js';
import {DeletionMaintenance} from '../server/deletion-maintenance.js';
import {writeRecordedSource} from './helpers/recorded-source.js';

async function fixture(t) {
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-publication-wait-'));
  const store=new Store(root);
  new AutoPost(store); new QuickPublish(store);
  const deletion=new SessionDeletion({store,density:{drop(){}}});
  const maintenance=new DeletionMaintenance(store,{interval:0,remove:(id,options)=>deletion.delete(id,options)});
  t.after(async()=>{
    await maintenance.close(); await deletion.close(); store.close();
    await fs.rm(root,{recursive:true,force:true});
  });
  const {id}=store.createSession({title:'测试场',status:'finished'});
  const source=await writeRecordedSource(store,store.session(id),path.join(root,'originals','sample.flv'));
  store.run("INSERT INTO auto_post_jobs(session,room,config,status) VALUES(?,'123','{}','queued')",id);
  const setStatus=status=>store.run('UPDATE auto_post_jobs SET status=? WHERE session=?',status,id);
  return {store,id,source,deletion,maintenance,setStatus};
}

test('撤回只取消清理；旧维护快照、普通重试、批量入口都不能重新授权删除',async t=>{
  const {store,id,source,deletion,maintenance}=await fixture(t);
  assert.equal(store.sessions().find(row=>row.id===id).publicationCleanupEligible,true);
  assert.equal((await deletion.delete(id)).waitingForPublication,true);
  assert.throws(()=>deletion.start(id,{batch:true,retry:true}),/仅能批量/);
  assert.deepEqual(store.cancelPublicationCleanup(id),{cancelled:true});
  assert.deepEqual(store.cancelPublicationCleanup(id),{cancelled:false});
  await deletion.delete(id,{afterPublication:true});
  await deletion.start(id,{retry:true}).done;
  await maintenance.tick();
  assert.equal(store.pendingCleanup().length,0);
  assert.equal(store.get('SELECT status FROM auto_post_jobs WHERE session=?',id).status,'queued');
  assert.equal(await fs.readFile(source.path,'utf8'),'fixture');
});

for (const status of ['blocked','failed','uncertain','simulated']) {
  test(`投稿状态 ${status} 时只接受明确放弃，刚恢复的任务不能用过期按钮清理`,async t=>{
    const {store,id,source,deletion,maintenance,setStatus}=await fixture(t);
    await deletion.delete(id);
    setStatus(status);
    assert.equal(store.pendingCleanup()[0].publicationNeedsAttention,true);
    await maintenance.tick();
    await deletion.start(id,{retry:true}).done;
    assert.equal(await fs.readFile(source.path,'utf8'),'fixture');
    setStatus('uploading');
    assert.throws(()=>deletion.start(id,{retry:true,abandonPublication:true}),{status:409});
    setStatus(status);
    const task=deletion.start(id,{retry:true,abandonPublication:true});
    assert.throws(()=>store.cancelPublicationCleanup(id),{status:409});
    assert.equal((await task.done).pending,false);
    assert.equal(store.pendingCleanup().length,0);
    await assert.rejects(fs.access(source.path),{code:'ENOENT'});
  });
}

test('同一场有多份快速投稿时逐份等待；独立未保存的导出仍会阻止清理',async t=>{
  const {store,id,source,deletion,maintenance,setStatus}=await fixture(t);
  store.run("INSERT INTO quick_publish_jobs(export_job,session,uid,title,status,form,updated) VALUES('first',?,'123','a','failed','{}',0),('second',?,'123','b','uploading','{}',0)",id,id);
  await deletion.delete(id);
  setStatus('submitted');
  assert.equal(store.pendingCleanup()[0].publicationNeedsAttention,false);
  assert.throws(()=>deletion.start(id,{retry:true,abandonPublication:true}),{status:409});
  store.run("UPDATE quick_publish_jobs SET status='submitted' WHERE export_job='second'");
  await maintenance.tick();
  assert.equal(store.pendingCleanup()[0].publicationNeedsAttention,true);
  store.run("UPDATE quick_publish_jobs SET status='submitted' WHERE export_job='first'");
  store.run("INSERT INTO jobs(id,session,status,data) VALUES('other',?,'save_failed','{}')",id);
  await maintenance.tick();
  assert.match(store.pendingCleanup()[0].purge_error,/尚未保存/);
  assert.equal(await fs.readFile(source.path,'utf8'),'fixture');
  store.run("UPDATE jobs SET status='done' WHERE id='other'");
  await maintenance.tick();
  assert.equal(store.pendingCleanup().length,0);
  await assert.rejects(fs.access(source.path),{code:'ENOENT'});
});
