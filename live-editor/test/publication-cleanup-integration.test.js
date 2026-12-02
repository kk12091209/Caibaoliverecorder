import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AutoPost } from '../server/auto-post.js';
import { BilibiliPublisher } from '../server/bilibili-publisher.js';
import { DeletionMaintenance } from '../server/deletion-maintenance.js';
import { SessionDeletion } from '../server/session-deletion.js';
import { Store } from '../server/store.js';
import { writeRecordedSource } from './helpers/recorded-source.js';

// Only the platform and encoder are simulated. The application owns the upload
// checkpoint, source receipts, deletion request and restart via its real database.
function offlineSdk(transfers, submissions, onFirstP2) {
  class Client {
    setAuth(values, uid) { this.auth = {values, uid}; }
    user = {getMyInfo: async () => ({profile:{mid:123}})};
    platform = {
      getArchivePre: async () => ({typelist:[{id:1,name:'测试',children:[{id:171,name:'测试分区'}]}]}),
      addMediaWebApiV3: async parts => {
        submissions.push(parts);
        return {aid:321,bvid:'BV19wHRznExk'};
      },
    };
  }
  class WebVideoUploader extends EventEmitter {
    constructor(part, auth, options) {
      super();
      this.part = part;
      this.options = options;
    }
    async upload() {
      const id = this.part.title === '弹幕版' ? 1 : 2;
      const firstP2 = id === 2 && !transfers.includes(2);
      transfers.push(id);
      this.options.onUploadStage('session');
      if (firstP2) {
        await onFirstP2();
        throw Object.assign(new Error('P2 connection reset before sending bytes'), {code:'ECONNRESET'});
      }
      const bytes = (await fs.stat(this.part.path)).size;
      this.options.onUploadStage('chunk');
      this.options.bandwidth.sent(1,0,bytes);
      this.options.bandwidth.confirm(1,bytes);
      return {cid:100 + id,filename:'video-'+id};
    }
  }
  return {Client, WebVideoUploader};
}

for (const timing of ['等待自动导出','P2 正在上传','P2 自动重试']) {
  test(`${timing}时确认素材清理，重启后完成投稿并只清原片`, async t => {
    const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-post-cleanup-'));
    const data = path.join(root,'data'), video = path.join(data,'originals','123','recording.flv');
    const clean = path.join(root,'clean.mp4'), danmaku = path.join(root,'danmaku.mp4');
    const transfers = [], submissions = [];
    let now = Date.now(), store, post, publisher, deletion, maintenance;
    const credentials = {
      get: () => 'DedeUserID=123; SESSDATA=fixture; bili_jct=fixture',
      snapshot: () => ({platforms:{bilibili:{configured:true}}}),
    };
    const anchor = {anchors:[{key:'bilibili:123'}],recordingForAnchor:() => null};
    const media = {
      enqueue: async (id, input, marker) => {
        store.run('INSERT INTO jobs(id,session,status,data,mode,file) VALUES(?,?,?,?,?,?)',
          'export',id,'queued',JSON.stringify(marker),input.mode,'');
        return {id:'export'};
      },
    };
    const sdk = offlineSdk(transfers,submissions,async () => {
      if (timing === 'P2 正在上传') {
        await confirmWaiting();
        publisher.updateRecording({state:'idle'});
      }
    });
    async function open() {
      store = new Store(data);
      publisher = await new BilibiliPublisher(store,credentials,{loadSdk:async () => sdk,now:() => now,isOnline:() => true}).initialize();
      post = new AutoPost(store,credentials,media,anchor,() => false,publisher);
      deletion = new SessionDeletion({store,density:{drop(){}}});
      maintenance = new DeletionMaintenance(store,{remove:(id,options) => deletion.delete(id,options),interval:0});
    }
    async function close() {
      await maintenance?.close();
      await deletion?.close();
      await post?.close();
      await publisher?.close();
      store?.close();
    }
    t.after(async () => {await close(); await fs.rm(root,{recursive:true,force:true});});
    await open();
    await post.settings('bilibili:123',{enabled:true,accountUid:'123',titleTemplate:'回放',description:'',homepage:'',
      tags:['直播'],categoryId:'171',copyright:1,mode:'dual'});
    const session = store.createSession({title:'场次',room:123,created:new Date(Date.now()+1).toISOString()});
    const source = await writeRecordedSource(store,session,video,{video:'source',xml:'<i></i>'});
    post.capture(session,'bilibili:123');
    store.run("UPDATE sessions SET duration=5,status='finished' WHERE id=?",session.id);
    async function confirmWaiting() {
      const task = deletion.start(session.id);
      assert.equal(task.accepted.waitingForPublication,true);
      await task.done;
      assert.equal(store.pendingCleanup().filter(row => row.id === session.id && row.waitingForPublication).length,1);
      assert.ok(store.session(session.id));
    }
    if (timing === '等待自动导出') await confirmWaiting();
    await post.tick();
    assert.equal(store.get('SELECT status FROM jobs WHERE id=?','export').status,'queued');
    await fs.writeFile(clean,'clean export');
    await fs.writeFile(danmaku,'danmaku export');
    store.run("UPDATE jobs SET status='done',file=?,data=json_set(data,'$.output',json(?)) WHERE id=?",
      clean,JSON.stringify({danmakuFile:danmaku}),'export');
    await post.tick();
    await post.tick();
    const row = store.get('SELECT result FROM auto_post_jobs WHERE session=?',session.id);
    const {taskId} = JSON.parse(row.result);
    const authorize = (owner,uid,id) => owner.kind === 'auto' && post.authorizes(owner.id,uid,id);
    await publisher.tick(authorize);
    const retry = (await publisher.task(taskId)).retry;
    assert.equal(retry.part,2);
    assert.equal(retry.completedParts,1);
    assert.deepEqual(transfers,[1,2]);
    await confirmWaiting();
    await confirmWaiting();
    await maintenance.tick();
    assert.equal(await fs.readFile(video,'utf8'),'source');
    await close();
    await open();
    await maintenance.tick();
    assert.equal(store.pendingCleanup().find(row => row.id === session.id)?.waitingForPublication,true);
    assert.equal(post.authorizes(session.id,'123',taskId),true);
    assert.equal(await fs.readFile(source.xml,'utf8'),'<i></i>');
    now = retry.retryAt - 1;
    await publisher.tick(authorize);
    assert.deepEqual(transfers,[1,2]);
    now++;
    await publisher.tick(authorize);
    await post.tick();
    assert.equal((await publisher.task(taskId)).status,'submitted');
    assert.deepEqual(transfers,[1,2,2]);
    assert.deepEqual(submissions.map(parts => parts.map(p => p.title)),[['弹幕版','纯净版']]);
    await maintenance.tick();
    assert.equal(store.pendingCleanup().length,0);
    assert.equal(store.get('SELECT id FROM sessions WHERE id=?',session.id),undefined);
    for (const file of [video,source.xml]) await assert.rejects(fs.access(file),{code:'ENOENT'});
    assert.equal(await fs.readFile(clean,'utf8'),'clean export');
    assert.equal(await fs.readFile(danmaku,'utf8'),'danmaku export');
    assert.equal(store.get('SELECT status FROM jobs WHERE id=?','export').status,'done');
  });
}
