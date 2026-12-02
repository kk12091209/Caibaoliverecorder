import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { TemporaryWorkspaces, processRunning } from '../server/temp-workspaces.js';
import { Media } from '../server/media.js';

const root=await fs.mkdtemp(path.join(os.tmpdir(),'bili-temp-cleanup-test-'));
const MARKER='.bili-temp-owner.json',deadPid=400000001;
const missing=async file=>assert.rejects(fs.access(file),error=>error.code==='ENOENT');
async function workspace(name,prefix='bili-export-') {
  const temporaryRoot=path.join(root,name,'data','temp'),manager=new TemporaryWorkspaces(temporaryRoot);
  return {temporaryRoot,manager,directory:await manager.create(prefix)};
}
async function orphan(f,changes={}) {
  const file=path.join(f.directory,MARKER),data=JSON.parse(await fs.readFile(file,'utf8'));
  await fs.writeFile(file,JSON.stringify({...data,ownerPid:deadPid,...changes}));f.manager.active.clear();
}
const collector=temporaryRoot=>new TemporaryWorkspaces(temporaryRoot,{processAlive:pid=>pid===process.pid});

test('有效owner的已退出孤儿被清理，probe/export临时文件与owner标记一起移除',async()=>{
  const f=await workspace('orphan');await fs.writeFile(path.join(f.directory,'part-0.mp4'),'large work file');await fs.writeFile(path.join(f.directory,'part-0.ass'),'subtitle');await orphan(f);
  const probe=await f.manager.create('bili-probe-');await fs.writeFile(path.join(probe,'sample.flv'),'sample');await orphan({...f,directory:probe});
  const original=path.join(path.dirname(f.temporaryRoot),'originals');await fs.mkdir(original);await fs.writeFile(path.join(original,'keep.flv'),'original');
  const result=await collector(f.temporaryRoot).cleanupStale();assert.equal(result.removed,2);await missing(f.directory);await missing(probe);await fs.access(path.join(original,'keep.flv'));
});

test('当前服务、活着或复用的子PID，以及未完成spawn登记的目录都保留',async()=>{
  const live=await workspace('live');await fs.writeFile(path.join(live.directory,'final.mp4'),'active');
  assert.equal((await new TemporaryWorkspaces(live.temporaryRoot).cleanupStale()).removed,0);await fs.access(live.directory);
  const child=await live.manager.create('bili-probe-');await fs.writeFile(path.join(child,'sample.flv'),'child');await orphan({...live,directory:child},{childPids:[process.pid]});
  const pending=await live.manager.create('bili-export-');live.manager.beforeSpawn(pending);await orphan({...live,directory:pending});
  assert.equal((await collector(live.temporaryRoot).cleanupStale()).removed,0);
  for(const directory of [live.directory,child,pending])await fs.access(directory);
  assert.equal(processRunning(process.pid),true);
});

test('未知旧目录、无owner的full reservation、无效标记与陌生文件保持原样',async()=>{
  const f=await workspace('unknown');await fs.writeFile(path.join(f.directory,'用户原片.flv'),'keep');await orphan(f);
  const names=['bili-probe-old','bili-full-old','ordinary-user-folder','bili-export-invalid'];
  for(const name of names)await fs.mkdir(path.join(f.temporaryRoot,name));
  await fs.writeFile(path.join(f.temporaryRoot,'bili-export-invalid',MARKER),'{invalid json');
  const outside=path.join(f.temporaryRoot,'ordinary-user-folder','keep.xml');await fs.writeFile(outside,'chat');
  const result=await collector(f.temporaryRoot).cleanupStale();assert.equal(result.removed,0);
  for(const name of names)await fs.access(path.join(f.temporaryRoot,name));await fs.access(path.join(f.directory,'用户原片.flv'));await fs.access(outside);
});

test('按素材清理只处理自己的已退出工作区，活跃、待保存、邻居和未知文件不误删',async()=>{
  const f=await workspace('session-owned'),manager=f.manager;
  const own=await manager.create('bili-export-','my-session');await fs.writeFile(path.join(own,'part-0.mp4'),'own');
  const neighbor=await manager.create('bili-probe-','another-session');await fs.writeFile(path.join(neighbor,'sample.flv'),'neighbor');
  await assert.rejects(manager.removeSession('my-session'),/仍在处理/);await fs.access(own);
  await orphan({...f,directory:own});
  const result=await collector(f.temporaryRoot).removeSession('my-session');assert.equal(result.deletedFiles,2);await missing(own);await fs.access(neighbor);
  const retained=await manager.create('bili-export-','saved-session');await fs.writeFile(path.join(retained,'final.mp4'),'only encoded copy');
  await orphan({...f,directory:retained},{retained:{jobId:'pending-save'}});
  await assert.rejects(collector(f.temporaryRoot).removeSession('saved-session'),/等待保存/);await fs.access(path.join(retained,'final.mp4'));
  const unknown = await manager.create('bili-export-', 'unknown-session');
  const untouched = path.join(unknown, 'keep.flv');
  const generated = path.join(unknown, 'gift-default-gift.png');
  const generatedNameButDirectory = path.join(unknown, 'part-0.mp4');
  await fs.writeFile(untouched, 'user file');
  await fs.writeFile(generated, 'generated gift');
  await fs.mkdir(generatedNameButDirectory);
  // A completed workspace owned by this very process is eligible for both
  // actions without restarting the service.
  assert.equal(await manager.finish(unknown), false);
  const first = await manager.removeSession('unknown-session');
  assert.deepEqual(first.retained.map(entry => entry.path).sort(), [untouched,generatedNameButDirectory].sort());
  assert.equal(first.deletedFiles, 0); // finish already removed the known file
  await missing(generated);

  const finished = await manager.removeSession('unknown-session', { keepRetained: true });
  assert.deepEqual(finished.retained, first.retained);
  assert.equal([...manager.active.values()].some(state => state.directory === unknown), false);
  await fs.unlink(untouched);
  await fs.rmdir(generatedNameButDirectory);
  await fs.writeFile(generatedNameButDirectory, 'user file with a recognized name');
  assert.equal((await collector(f.temporaryRoot).cleanupStale()).removed, 0);
  assert.equal(await fs.readFile(generatedNameButDirectory, 'utf8'), 'user file with a recognized name');
});

test('明确删除素材可清理已停止的编码检查点，等待发布的工作区继续保留', async () => {
  const f = await workspace('session-checkpoints');
  const directory = await f.manager.create('bili-export-', 'checkpoint-session');
  await fs.writeFile(path.join(directory, 'part-0-block-12-0-danmaku.mp4'), 'encoded block');
  await orphan({ ...f, directory }, { retained: { jobId: 'failed-export', processing: { signature: 'fixture' } } });
  assert.equal((await collector(f.temporaryRoot).removeSession('checkpoint-session')).deletedFiles, 2);
  await missing(directory);
});

test('单场清理保留系统索引，目录里只有索引时不留下待核对任务',async()=>{
  const f=await workspace('desktop-metadata');
  const directory=await f.manager.create('bili-export-','meta-session');
  const metadata=['.DS_Store','Desktop.INI'];
  for(const name of metadata)await fs.writeFile(path.join(directory,name),'desktop metadata');
  await fs.writeFile(path.join(directory,'connected-clean-video.mp4'),'rendered video');
  // A directory with a system filename is still an unknown user entry.
  const unknown=path.join(directory,'Thumbs.db');
  await fs.mkdir(unknown);
  await orphan({...f,directory});
  const manager=collector(f.temporaryRoot);
  const signed=manager.confirmation(directory,manager.reviewMarker(directory),metadata[0],
    await fs.lstat(path.join(directory,metadata[0]),{bigint:true}));
  await assert.rejects(manager.removeReviewed({directory:path.basename(directory),file:metadata[0],confirmation:signed,confirmed:true}));
  const result=await manager.removeSession('meta-session',{keepRetained:true});
  assert.deepEqual(result.retained.map(item=>item.path),[unknown]);
  await missing(path.join(directory,'connected-clean-video.mp4'));
  await fs.rmdir(unknown);
  await fs.writeFile(unknown,'desktop metadata');
  metadata.push('Thumbs.db');
  const second=await manager.removeSession('meta-session');
  assert.deepEqual(second.retained,[]);
  assert.deepEqual(second.waiting,[]);
  assert.deepEqual((await fs.readdir(directory)).sort(),metadata.sort());
  assert.equal(manager.journal.has(path.basename(directory)),false);
});

test('目录联接、内部链接和marker硬链接都不会穿透到其他文件',async()=>{
  const f=await workspace('links');await orphan(f);
  const outside=path.join(root,'outside-link-target');await fs.mkdir(outside);const kept=path.join(outside,'keep.flv');await fs.writeFile(kept,'outside original');
  await fs.symlink(outside,path.join(f.directory,'part-0.mp4'),process.platform==='win32'?'junction':'dir');
  const alias=path.join(f.temporaryRoot,'bili-export-linked');await fs.symlink(outside,alias,process.platform==='win32'?'junction':'dir');
  const hard=await f.manager.create('bili-probe-');await orphan({...f,directory:hard});await fs.link(kept,path.join(hard,'sample.flv'));
  const markerLink=await f.manager.create('bili-export-');await orphan({...f,directory:markerLink});await fs.link(path.join(markerLink,MARKER),path.join(outside,'owner-copy.json'));
  assert.equal((await collector(f.temporaryRoot).cleanupStale()).removed,0);
  for(const file of [kept,f.directory,alias,hard,markerLink])await fs.access(file);
});

test('temp根目录自身被junction重定向时不扫描目标',async()=>{
  const f=await workspace('root-link');await fs.writeFile(path.join(f.directory,'final.mp4'),'keep');await orphan(f);
  const alias=path.join(root,'temp-alias');await fs.symlink(f.temporaryRoot,alias,process.platform==='win32'?'junction':'dir');
  const result=await collector(alias).cleanupStale();assert.equal(result.removed,0);assert.ok(result.skipped);await fs.access(f.directory);
  await assert.rejects(new TemporaryWorkspaces(alias).create('bili-probe-'),/链接|路径/);
});

test('Windows 暂时占用已清空的工作区时，同一进程重试能关闭目录并回收登记',async t=>{
  const f=await workspace('locked-empty-workspace');
  await fs.writeFile(path.join(f.directory,'final.mp4'),'done');
  const rmdir=fs.rmdir.bind(fs);
  const lock=t.mock.method(fs,'rmdir',async (directory,...args)=>{
    if(directory===f.directory)throw Object.assign(new Error('directory busy'),{code:'EBUSY'});
    return rmdir(directory,...args);
  });
  assert.equal(await f.manager.finish(f.directory),false);
  assert.deepEqual(await fs.readdir(f.directory),[]);
  lock.mock.restore();
  const neighbor=path.join(f.directory,'later.tmp');
  await fs.writeFile(neighbor,'new arrival');
  assert.equal((await f.manager.cleanupStale()).removed,0);
  assert.equal(await fs.readFile(neighbor,'utf8'),'new arrival');
  await fs.unlink(neighbor);
  assert.equal((await f.manager.cleanupStale()).removed,1);
  await missing(f.directory);
  assert.equal(f.manager.journal.has(path.basename(f.directory)),false);
});

test('进程权限或状态检查异常按活跃处理，删除I/O失败保留marker以便重试',async t=>{
  const f=await workspace('errors');const work=path.join(f.directory,'final.mp4');await fs.writeFile(work,'keep until safe');await orphan(f);
  const uncertain=new TemporaryWorkspaces(f.temporaryRoot,{processAlive:()=>{throw Object.assign(new Error('denied'),{code:'EPERM'});}});
  assert.equal((await uncertain.cleanupStale()).removed,0);await fs.access(work);
  const unlink=fs.unlink.bind(fs),mocked=t.mock.method(fs,'unlink',async file=>{if(file===work)throw Object.assign(new Error('locked'),{code:'EPERM'});return unlink(file);});
  assert.equal((await collector(f.temporaryRoot).cleanupStale()).removed,0);await fs.access(work);await fs.access(path.join(f.directory,MARKER));mocked.mock.restore();
  assert.equal((await collector(f.temporaryRoot).cleanupStale()).removed,1);await missing(f.directory);
});

test('Media登记实际子进程PID，子进程运行期间finally保留目录，退出后自动完成清理',async()=>{
  const data=path.join(root,'actual-child','data'),media=new Media({root:data});
  const directory=await media.temporaryDirectory('bili-export-');await fs.writeFile(path.join(directory,'final.mp4'),'work');
  const child=media.spawnTracked(process.execPath,['-e','setTimeout(()=>{},10000)'],{windowsHide:true,stdio:'ignore'},directory);
  const closed=new Promise(resolve=>child.once('close',resolve));
  try {
    const marker=JSON.parse(await fs.readFile(path.join(directory,MARKER),'utf8'));
    assert.equal(marker.ownerPid,process.pid);assert.equal(marker.pendingSpawns,0);assert.ok(marker.childPids.includes(child.pid));
    assert.equal(await media.temporaryWorkspaces.finish(directory),false);await fs.access(directory);
    assert.equal((await media.cleanupStaleTemporary()).removed,0);
  } finally {child.kill();await closed;await media.temporaryWorkspaces.finish(directory);media.close();}
  await missing(directory);
});

test('spawn前pending标记先落盘，登记后清除；普通完成清理支持重复并发调用',async()=>{
  const f=await workspace('pending-record');const ticket=f.manager.beforeSpawn(f.directory);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.directory,MARKER),'utf8')).pendingSpawns,1);
  f.manager.spawned(ticket,null);assert.equal(JSON.parse(await fs.readFile(path.join(f.directory,MARKER),'utf8')).pendingSpawns,0);
  await Promise.all([f.manager.finish(f.directory),f.manager.finish(f.directory),f.manager.cleanupStale()]);await missing(f.directory);
});

test('服务关闭先中止预览等待，再停止子进程',()=>{
  const media=new Media({root:path.join(root,'closing','data')}),controller=new AbortController();let killed=false;
  media.previews.set('preview',{controller});media.children.add({kill:()=>{assert.equal(controller.signal.aborted,true);killed=true;}});
  media.close();assert.equal(killed,true);assert.equal(media.closed,true);
  assert.throws(()=>media.spawnTracked(process.execPath,['-e','process.exit(0)'],{windowsHide:true}),/关闭/);
});

test('关闭期间尚未启动的probe不能再创建ffprobe进程，既有工作区仍可清理',async()=>{
  const media=new Media({root:path.join(root,'closing-probe','data')}),directory=await media.temporaryDirectory('bili-probe-');
  const file=path.join(directory,'sample.flv');await fs.writeFile(file,'sample');media.close();
  await assert.rejects(media.probe(file),/关闭/);assert.equal(media.children.size,0);
  await media.temporaryWorkspaces.finish(directory);await missing(directory);
});

test.after(async()=>{if(path.dirname(root)===path.resolve(os.tmpdir())&&path.basename(root).startsWith('bili-temp-cleanup-test-'))await fs.rm(root,{recursive:true,force:true});});
