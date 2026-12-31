import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {testProtection,biliFixture,douyinFixture,xiaohongshuFixture} from './credential-fixtures.js';

// For a release rehearsal point this to a verified previous live-editor copy
// with its sibling shared/ directory. Never pass a user's data directory.
const previous = process.env.CAIBO_PREVIOUS_EDITOR;
const here = new URL('../',import.meta.url);
const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg', ffprobe=process.env.FFPROBE_PATH||'ffprobe';
const digest=async file=>createHash('sha256').update(await fs.readFile(file)).digest('hex');
const cookies={bilibili:biliFixture,douyin:douyinFixture,xiaohongshu:xiaohongshuFixture};
const prefs={
  'bilibili-rooms':[{roomId:42,shortId:10,name:'主房间',title:'测试',autoRecord:true,enabled:false}],
  'recorder-resume-rooms':[99],
  'douyin-rooms':[{webRid:'42',name:'同号房间',autoRecord:false,enabled:true}],
  'douyin-follow-users':[{uid:'9007199254740993999',name:'跟随主播',enabled:false}],
  'xiaohongshu-anchors':[{uid:'1234567890abcdef12345678',name:'待机主播',enabled:true,roomId:''}],
  'backgroundPreparationEnabled':false,'danmaku-per-second':5,
  'recording-style':{cameraSize:18,cameraPosition:'top-right'},
  'danmaku-style':{size:0.8,opacity:90,speed:1.2,fps:30,areaTop:0,areaHeight:1},
};

async function loadEditor(base) {
  const read=name=>import(new URL('server/'+name+'.js',base));
  const [{Store},{PlatformCredentials},{MultiPlatformRecorder},{Ingestor},{Media}] =
    await Promise.all(['store','platform-credentials','multi-platform-recorder','ingest','media'].map(read));
  return {Store,PlatformCredentials,MultiPlatformRecorder,Ingestor,Media};
}

for(const platform of Object.keys(cookies))
  test(platform+' settings, credentials, rooms, edits, prepared video and dual exports survive upgrade and rollback',
  {timeout:60000},async t=>{
    const old=await loadEditor(previous?pathToFileURL(path.resolve(previous)+path.sep):here);
    const current=await loadEditor(here);
    t.diagnostic(previous ? 'Using separate editor '+JSON.parse(await fs.readFile(path.join(previous,'package.json'))).version :
      'Using controlled settings written by the current editor');
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'recording-roundtrip-'));
    const video=path.join(root,'originals',platform,'sample.flv'), xml=video.replace('.flv','.xml');
    const destination=path.join(root,'exports');
    const protection=testProtection();
    await fs.mkdir(path.dirname(video),{recursive:true});
    await fs.mkdir(destination);
    let store,recorder,credentials,media,ingestor;
    async function close() {
      ingestor?.stop();
      media?.close();
      await media?.waitForSaves();
      await recorder?.close();
      await credentials?.close();
      store?.close();
      ingestor=media=recorder=credentials=store=null;
    }
    t.after(async()=>{await close();await fs.rm(root,{recursive:true,force:true});});
    async function open(code,initial=false){
      store=new code.Store(root);
      if(initial)for(const [key,value] of Object.entries({...prefs,'export-directory':destination}))store.setting(key,value);
      credentials=await new code.PlatformCredentials(root,{protection,store}).initialize();
      recorder=new code.MultiPlatformRecorder(store,{credentials});
      media=new code.Media(store,{ffmpeg,ffprobe,exportAcceleration:'software',renderCacheOptions:{minFreeBytes:0,maxBytes:1024**3}});
    }
    execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=size=384x216:rate=30','-f','lavfi','-i',
      'anullsrc=r=48000:cl=stereo','-t','3','-c:v','libx264','-preset','ultrafast','-g','30','-bf','0','-c:a','aac','-f','flv',video]);
    await fs.writeFile(xml,'<i><d p="0.50,1,25,16777215,0,0,0,0" user="观众">保留</d><d p="1.75,1,25,16777215,0,0,0,0" user="观众">隐藏</d></i>');
    const originals=await Promise.all([video,xml].map(digest));
    await open(old,true);
    for(const [id,value] of Object.entries(cookies))await credentials.save(id,value);
    assert.equal(credentials.expire('douyin',credentials.generation('douyin')),true);
    const states=credentials.snapshot().platforms;
    const sealed=await Promise.all(Object.keys(cookies).map(id=>digest(credentials.file(id))));
    const session=store.createSession({room:platform==='bilibili'?42:0,title:'旧版实录样本',status:'finished'});
    const origin=platform==='bilibili'?null:{platform,hostName:'样本主播',roomId:'570530566834076942',
      ...(platform==='douyin'?{webRid:'42'}:{uid:prefs['xiaohongshu-anchors'][0].uid})};
    const originKey=platform+'-session:'+session.id;
    if(origin)store.setting(originKey,origin);
    const source=store.addSource(session.id,video,0,session.created,true);
    ingestor=new old.Ingestor(store);
    for(let i=0;i<5;i++)await ingestor.tick();
    assert.equal(store.sources(session.id)[0].closed,2);
    const comments=()=>store.all('SELECT id,text,time FROM danmaku WHERE session=? ORDER BY time',session.id);
    const originalMessages=comments();
    assert.equal(originalMessages.length,2);
    store.saveEdit(session.id,{revision:0,ranges:[{start:0.25,end:2.5}],excluded:[originalMessages[1].id]});
    const edit=store.edit(session.id);
    const expectedFrames=Math.round(store.session(session.id).duration*30);
    assert.ok(expectedFrames>=90);
    for(let n=0;n<8;n++){
      if((await media.prepareNext(session.id)).done)break;
      if(n===7)assert.fail('old editor did not finish preparing the sample');
    }
    const anchors=()=>recorder.anchors.map(({key,enabled,autoRecord})=>({key,enabled,autoRecord}));
    const originalAnchors=anchors();
    assert.equal(originalAnchors.length,4);
    const callbackIdentity=['recorder-secret','webhook-secret'].map(key=>store.setting(key));
    const check=async()=>{
      assert.deepEqual(anchors(),originalAnchors);
      if(origin)assert.deepEqual(store.setting(originKey),origin);
      assert.equal(recorder.materialOrigins([store.session(session.id)])[0].platform,platform);
      assert.deepEqual(credentials.snapshot().platforms,states);
      assert.equal(credentials.get('douyin'),'');
      assert.equal(credentials.get('xiaohongshu'),xiaohongshuFixture);
      assert.equal(credentials.get('bilibili'),biliFixture);
      assert.deepEqual(await Promise.all(Object.keys(cookies).map(id=>digest(credentials.file(id)))),sealed);
      assert.deepEqual(['recorder-secret','webhook-secret'].map(key=>store.setting(key)),callbackIdentity);
      for(const [key,value] of Object.entries({...prefs,'export-directory':destination}))assert.deepEqual(store.setting(key),value);
      assert.deepEqual(store.edit(session.id),edit);
      assert.deepEqual(comments(),originalMessages);
      assert.equal(store.sources(session.id)[0].id,source.id);
      assert.equal(store.get('PRAGMA quick_check').quick_check,'ok');
      assert.deepEqual(await Promise.all([video,xml].map(digest)),originals);
    };
    await close();
    await open(current);
    await check();
    const job=await media.enqueue(session.id,{scope:'full',mode:'dual',exportDirectory:destination});
    for(let i=0;i<500 && media.processing;i++)await delay(50);
    const saved=store.get('SELECT status,error,file,data FROM jobs WHERE id=?',job.id);
    assert.equal(saved.status,'done',saved.error);
    const data=JSON.parse(saved.data);
    t.diagnostic('reused '+data.reusedVideoSeconds+' s, rendered '+data.renderedVideoSeconds+' s');
    assert.equal(Math.round(data.reusedVideoSeconds*30),expectedFrames);
    assert.equal(data.renderedVideoSeconds,0);
    const outputs=[saved.file,data.output.danmakuFile];
    assert.notEqual(...outputs);
    for(const file of outputs){
      assert.ok(file.startsWith(destination+path.sep));
      execFileSync(ffmpeg,['-v','error','-xerror','-i',file,'-map','0:v','-map','0:a','-f','null','-']);
    }
    const hashes=await Promise.all(outputs.map(digest));
    await close();
    await open(old);
    await check();
    assert.equal(store.get('SELECT status FROM jobs WHERE id=?',job.id).status,'done');
    assert.deepEqual(await Promise.all(outputs.map(digest)),hashes);
  });
