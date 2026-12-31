import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg', ffprobe=process.env.FFPROBE_PATH||'ffprobe';
const ff=(...args)=>execFileSync(ffmpeg,['-v','error',...args],{maxBuffer:4*1024*1024});
const current=new URL('../',import.meta.url);
const previous=process.env.CAIBO_PREVIOUS_EDITOR
  ? pathToFileURL(path.resolve(process.env.CAIBO_PREVIOUS_EDITOR)+path.sep) : current;
const crop={main:{x:0,y:44/180,w:.5,h:.5},camera:{x:.75,y:44/180,w:.25,h:1/3}};

async function open(root,base,blockSeconds){
  const load=name=>import(new URL('server/'+name+'.js',base));
  const [{Store},{LinkmicIndex},{Ingestor},{Media}]=await Promise.all(['store','linkmic','ingest','media'].map(load));
  const store=new Store(root);
  store.linkmic=new LinkmicIndex(store,{ffmpeg});
  const ingest=new Ingestor(store);
  const media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software',renderBlockSeconds:blockSeconds,
    renderCacheOptions:{minFreeBytes:0,maxBytes:1024**3}});
  media.work=async()=>{};
  return {store,ingest,media,async close(){
    media.close();await media.waitForSaves();await media.renderCache.close();
    ingest.stop();await store.linkmic.close();store.close();
  }};
}

function verify(file,overlap){
  ff('-xerror','-i',file,'-map','0:v','-map','0:a','-f','null','-');
  const pixel=(time,x,y)=>{
    const frame=ff('-ss',String(time),'-i',file,'-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1');
    assert.equal(frame.length,320*180*3);
    return [...frame.subarray((y*320+x)*3,(y*320+x)*3+3)];
  };
  // The first two blocks retain the baked-in camera. In the tail the crop
  // moves to the top right and the former camera region becomes blue.
  for(const time of [8,46,61,64])assert.ok(pixel(time,300,90).every(n=>n>200),'original at '+time);
  for(const time of (overlap?[29,62]:[62])){
    assert.ok(pixel(time,280,20).every(n=>n>200),'camera at '+time);
    const [red,,blue]=pixel(time,300,90);
    assert.ok(red<70 && blue>180,'main at '+time);
  }
}

for(const [name,automatic,overlap] of [
  ['late camera only',false,false],
  ['prior whole-profile camera keys and automatic export',true,false],
  ['camera enters a previously cached block',false,true],
])test('Douyin 30s block reuse after restart: '+name,
  {timeout:120000},async t=>{
    const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-camera-tail-'));
    const data=path.join(root,'data'),file=path.join(data,'originals','douyin','42','source.flv');
    let app;
    t.after(async()=>{await app?.close();await fs.rm(root,{recursive:true,force:true});});
    await fs.mkdir(path.dirname(file),{recursive:true});
    ff('-f','lavfi','-i','color=black:size=320x180:rate=30','-f','lavfi','-i','anullsrc=r=48000:cl=stereo',
      '-vf','drawbox=x=0:y=44:w=160:h=90:color=blue:t=fill,drawbox=x=240:y=44:w=80:h=60:color=white:t=fill',
      '-t','65','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-g','30','-bf','0','-c:a','aac','-f','flv',file);
    await fs.writeFile(file.replace('.flv','.xml'),'<i><d p="3,1,25,16777215,0,0,0,0" user="观众">第一条</d><d p="34,1,25,16777215,0,0,0,0" user="观众">第二条</d></i>');
    app=await open(data,previous,30);
    const session=app.store.createSession({room:0,title:'抖音样本',status:'finished'});
    const id=session.id;
    app.store.setting('douyin-session:'+id,{platform:'douyin',webRid:'42',roomId:'570530566834076942'});
    app.store.setting('recording-style',{cameraPosition:'top-right',cameraSize:24});
    const source=app.store.addSource(id,file,0,session.created,true);
    for(let i=0;i<8;i++)await app.ingest.tick();
    assert.equal(app.store.sources(id)[0].closed,2);
    await app.store.linkmic.ensure(id);
    const addCamera=(start,end)=>app.store.run('INSERT INTO camera_frames(source,time,end,data) VALUES(?,?,?,?)',
      source.id,start,end,JSON.stringify({layout:crop}));
    if(automatic)addCamera(61.5,63.5);
    let progress;
    for(let i=0;i<6;i++){
      progress=await app.media.prepareNext(id,{ranges:[{start:0,end:60}]});
      if(progress.done)break;
    }
    assert.equal(progress.preparedSeconds,60);
    await app.close();app=null;
    app=await open(data,current,60);
    if(!automatic)addCamera(61.5,63.5);
    if(overlap)addCamera(28.5,29.5);
    // Exercise the automatic export snapshot, with no uploader or real credentials.
    const job=await app.media.enqueue(id,{scope:'full',mode:'dual',exportDirectory:path.join(root,'exports')},
      automatic?{autoPost:id}:undefined);
    const main=await app.media.exportJob(job);
    const stats=job.performance;
    t.diagnostic(JSON.stringify({route:stats.route,inventory:stats.cacheAudit?.inventory,
      reused:job.reusedVideoSeconds,rendered:job.renderedVideoSeconds,ratio:stats.cacheRatio}));
    assert.equal(stats.cacheAudit.inventory,60);
    assert.equal(stats.platform,'douyin');
    assert.equal(stats.cacheMiss,undefined);
    assert.equal(job.reusedVideoSeconds,overlap?30:60);
    assert.equal(job.renderedVideoSeconds,overlap?35:5);
    assert.equal(job.preparationFallback,undefined);
    verify(main,overlap);verify(job.output.danmakuFile,overlap);
  });
