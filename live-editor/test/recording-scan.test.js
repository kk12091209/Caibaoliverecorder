import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {Store} from '../server/store.js';
import {Recorder} from '../server/recorder.js';
import {Ingestor,sourceStream} from '../server/ingest.js';
import {Media} from '../server/media.js';

const wall='2026-12-01T15:00:00Z';
const event=(type,file)=>({EventId:type+file,EventType:type,EventTimestamp:wall,EventData:{RoomId:42,FileOpenTime:wall,RelativePath:path.basename(file)}});
async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'recorder-scan-')),store=new Store(root),r=new Recorder(store);
  t.after(async()=>{store.close();await fs.rm(root,{force:true,recursive:true});});
  r.rooms=[{roomId:42,recording:true,streaming:true,recordingTaskId:'a'}];
  await fs.mkdir(r.directory,{recursive:true});
  return {store,r,file:path.join(r.directory,'recording.flv')};
}
function afterListing(t,callback){
  const readdir=fs.readdir;
  return t.mock.method(fs,'readdir',async(...args)=>{
    const entries=await readdir(...args);
    await callback();
    return entries;
  },{times:1});
}

test('枚举目录后开录仍能索引追加内容，末尾可预览和导出',async t=>{
  const {store,r,file}=await fixture(t),ingest=new Ingestor(store);
  const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
  const data=execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=30','-t','5','-c:v','libx264','-g','30','-bf','0','-an','-f','flv','pipe:1']);
  const cut=Math.floor(data.length/4);
  afterListing(t,async()=>{await fs.writeFile(file,data.subarray(0,cut));await r.event(event('FileOpening',file));});
  await r.reconcile();
  const current=()=>store.get('SELECT * FROM sources WHERE path=?',file);
  assert.equal(current().closed,0);
  await ingest.tick();
  await fs.appendFile(file,data.subarray(cut));
  await r.event(event('FileClosed',file));
  for(let i=0;i<3;i++)await ingest.tick();
  const source=current();
  assert.equal(source.error,'');assert.equal(source.closed,2);assert.equal(source.pos,data.length);
  assert.ok(source.duration>4.9);
  const tail=[];
  for await(const block of sourceStream(store,source.id,4,5))tail.push(block);
  const frames=execFileSync(ffprobe,['-v','error','-count_frames','-select_streams','v:0','-show_entries','stream=nb_read_frames','-of','csv=p=0','pipe:0'],{input:Buffer.concat(tail)});
  assert.ok(Number(frames)>=28);
  const media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});
  const output=await media.exportJob({id:'tail',session:source.session,ranges:[{start:3.9,end:source.duration}],excluded:[],revision:0,mode:'clean'});
  const duration=execFileSync(ffprobe,['-v','error','-show_entries','format=duration','-of','csv=p=0',output]);
  assert.ok(Number(duration)>0.9);
});
test('目录清单遗漏、任务换线均不能封口，确认未录制后能收尾',async t=>{
  const {store,r,file}=await fixture(t);
  const {id}=store.createSession({room:42,created:wall});
  store.addSource(id,file,0,wall,false);
  const state=()=>store.get('SELECT closed FROM sources WHERE path=?',file).closed;
  await r.reconcile();assert.equal(state(),0);
  await fs.writeFile(file,'');
  r.rooms[0].recording=false;
  afterListing(t,()=>{r.rooms[0].recordingTaskId='b';});
  await r.reconcile();assert.equal(state(),0);
  await r.reconcile();assert.equal(state(),1);
});
test('在途的旧房间状态不能结束新收到的开录事件',async t=>{
  const {store,r,file}=await fixture(t);
  await fs.writeFile(file,'');
  r.online=true;
  r.api=async route=>{
    assert.equal(route,'room');
    await r.event(event('FileOpening',file));
    return [{roomId:42,recording:false,streaming:false,autoRecord:true}];
  };
  await r.poll();
  assert.equal(r.error,'');
  assert.equal(store.get('SELECT closed FROM sources WHERE path=?',file).closed,0);
  assert.equal(store.get('SELECT status FROM sessions').status,'recording');
});
test('分批排除已登记历史文件，跳过其他平台，普通巡检可补回遗漏的新分段',async t=>{
  const {store,r,file}=await fixture(t);
  const {id}=store.createSession({room:42,created:wall});
  const files=Array.from({length:300},(_,i)=>path.join(r.directory,i+'.flv'));
  await Promise.all(files.map(f=>fs.writeFile(f,'')));
  store.transaction(()=>{for(const f of files)store.addSource(id,f,0,wall,true);});
  for(const dir of ['douyin','xiaohongshu'])await fs.mkdir(path.join(r.directory,dir));
  const stat=t.mock.method(fs,'stat'),read=t.mock.method(fs,'readdir'),get=t.mock.method(store,'get');
  await r.reconcile();
  assert.equal(stat.mock.callCount(),0);
  assert.ok(get.mock.callCount()<5);
  assert.equal(read.mock.callCount(),1);
  await fs.writeFile(file,'');await r.event(event('FileOpening',file));
  await fs.writeFile(path.join(r.directory,'next.flv'),'');
  await fs.writeFile(path.join(r.directory,'next.xml'),'<i><BililiveRecorderRecordInfo roomid="42" start_time="2026-12-01T15:01:00Z" /></i>');
  await r.reconcile({full:false});
  assert.equal(store.get('SELECT closed FROM sources WHERE path=?',file).closed,1);
  assert.equal(store.get('SELECT count(*) AS n FROM sources WHERE closed=0').n,1);
});
test('有可信关闭记录的旧短索引只提示一次，不重写原片或剪辑',async t=>{
  const {store,r,file}=await fixture(t),warnings=[];
  store.diagnostics={record:(...args)=>warnings.push(args)};
  const {id}=store.createSession({room:42,status:'finished'});
  const source=store.addSource(id,file,0,wall,true);
  store.run("UPDATE sources SET closed=2,pos=100 WHERE id=?",source.id);
  store.run('INSERT INTO source_file_receipts(source,path,fingerprint) VALUES(?,?,?)',source.id,file,JSON.stringify({size:'300'}));
  await fs.writeFile(file,'test');
  const edit=store.edit(id);
  await r.reconcile();await r.reconcile();
  assert.equal(warnings.length,1);
  assert.match(warnings[0][1],/100 字节.*300 字节/);
  assert.equal(store.get('SELECT pos FROM sources WHERE id=?',source.id).pos,100);
  assert.equal(await fs.readFile(file,'utf8'),'test');
  assert.deepEqual(store.edit(id),edit);
});
