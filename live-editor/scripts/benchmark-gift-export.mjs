// A self-contained offline replay. Recorded media and account data are never read.
// node scripts/benchmark-gift-export.mjs --seconds 122 --size 720x1280 --warm --verify
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const here=fileURLToPath(new URL('..',import.meta.url));
const {values}=parseArgs({options:{
  seconds:{type:'string',default:'122'},size:{type:'string',default:'720x1280'},
  icons:{type:'string',default:'18'},software:{type:'boolean'},warm:{type:'boolean'},tail:{type:'boolean'},verify:{type:'boolean'},
  edits:{type:'boolean'},manual:{type:'boolean'},implementation:{type:'string',default:here},
}});
const root=path.resolve(values.implementation),seconds=Number(values.seconds),size=values.size,icons=Number(values.icons);
assert.ok(Number.isInteger(seconds)&&seconds>=60&&seconds<=14400,'duration must be 60–14400 seconds');
assert.ok(/^\d{3,4}x\d{3,4}$/.test(size)&&size.split('x').every(n=>Number(n)>=128&&Number(n)<=3840&&Number(n)%2===0));
assert.ok(Number.isInteger(icons)&&icons>=0&&icons<=64);
if(values.edits)assert.ok(seconds>=120&&!values.warm&&!values.tail,'--edits needs 120+ seconds and runs separately from --warm / --tail');
const tool=name=>path.resolve(here,'../.tools/runtime/ffmpeg',name+(process.platform==='win32'?'.exe':''));
const ffmpeg=process.env.FFMPEG_PATH||tool('ffmpeg'),ffprobe=process.env.FFPROBE_PATH||tool('ffprobe');
const exec=(program,...args)=>execFileSync(program,['-v','error',...args],{windowsHide:true});
const load=key=>import(pathToFileURL(path.join(root,key+'.js')));
const [{Store},{Ingestor},{Media},{saveGift,giftFromXml},{giftIconKey,GiftIcons},{DEFAULT_GIFT_STYLE}]=await Promise.all([
  'server/store','server/ingest','server/media','server/gifts','server/gift-icons','shared/gifts'
].map(load));
const dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-offline-bench-'));
const fixture=path.join(dir,'sample.mp4'),file=path.join(dir,'source.flv');
let store,media,ingest;

// Outside all measured intervals. Read compressed samples from the generated
// fixture only. Ignore per-encoder SEI only when comparing independent P1
// encodes. Keep every byte, including SEI, in the P2 stream-copy check.
const checks=[];
function streamHashes(name,{original=false,baked=false}={}){
  const data=exec(ffmpeg,'-xerror','-i',name,...(original?['-t',String(seconds)]:[]),
    '-map','0:v:0','-map','0:a:0','-c','copy','-bsf:v','h264_mp4toannexb'+(baked?',filter_units=remove_types=6':''),
    '-f','streamhash','-hash','sha256','pipe:1').toString();
  const video=data.match(/^0,v,SHA256=([a-f0-9]{64})/m)?.[1],audio=data.match(/^1,a,SHA256=([a-f0-9]{64})/m)?.[1];
  assert.ok(video&&audio,'expected a complete video and audio hash');
  return {video,audio};
}
// Different cut points (e.g. 2 × 31 s and 60 s + 2 s) and encoder
// decisions can change compressed samples. Compare the decoded frames then.
async function compareImages(cold,warm,frames){
  execFileSync(ffmpeg,['-v','error','-xerror','-i',cold,'-i',warm,
    '-lavfi','[0:v:0][1:v:0]ssim=stats_file=quality.log:shortest=1','-an','-f','null','-'],
  {windowsHide:true,cwd:dir});
  const log=await fs.open(path.join(dir,'quality.log'));
  let count=0,sum=0,min=Infinity,lowestFrame;
  try {
    for await(const line of log.readLines()){
      const match=line.match(/All:([-+.0-9]+)/);
      assert.ok(match&&Number.isFinite(Number(match[1])),'invalid frame comparison');
      const value=Number(match[1]);
      count++;sum+=value;
      if(value<min){min=value;lowestFrame=count;}
    }
  }finally{await log.close();}
  assert.equal(count,frames,'unexpected frame count while comparing cold and warm results');
  return {frames:count,meanSsim:Number((sum/count).toFixed(6)),minSsim:min,lowestFrame};
}
// Keep the long recording check bounded. ffprobe writes its packet list
// once to our private directory; only one digest per second stays in memory.
async function packetTimeline(file){
  const csv=await fs.open(path.join(dir,'video-packets.csv'),'w+');
  const times=createHash('sha256'),pictures=new Map();
  let frames=0;
  try{
    execFileSync(ffprobe,['-v','error','-select_streams','v:0','-show_packets','-show_data_hash','sha256',
      '-show_entries','packet=pts_time,dts_time,duration_time,data_hash','-of','csv=p=0',file],
    {stdio:['ignore',csv.fd,'inherit'],windowsHide:true});
    for await(const line of csv.readLines({start:0,autoClose:false})){
      if(!line)continue;
      const [pts,dts,duration,hash]=line.split(','),second=Math.floor(Number(pts));
      assert.ok(Number.isFinite(second)&&/^SHA256:[a-f0-9]{64}$/.test(hash),'missing packet digest');
      times.update([pts,dts,duration].join(',')+'\n');
      if(!pictures.has(second))pictures.set(second,createHash('sha256'));
      pictures.get(second).update(hash);
      frames++;
    }
  }finally{await csv.close();}
  for(const [second,hash] of pictures)pictures.set(second,hash.digest('hex'));
  return {times:times.digest('hex'),pictures,frames};
}

async function verifyLocalEdit(original,edited,at){
  assert.equal(new Set([...original.files,...edited.files]).size,4,'the earlier pair must have its own paths');
  const before=await packetTimeline(original.files[1]),after=await packetTimeline(edited.files[1]);
  assert.equal(before.frames,original.report.tracks[1].frames);
  assert.equal(after.frames,before.frames);
  assert.equal(after.times,before.times,'editing changed video timestamps');
  const changedSeconds=[...before.pictures.keys()].filter(i=>before.pictures.get(i)!==after.pictures.get(i));
  assert.ok(changedSeconds.some(i=>i>=at&&i<=at+6),'no picture changed near the new comment');
  const first=Math.floor(at/60)*60;
  assert.ok(changedSeconds.every(i=>i>=first&&i<first+60),'untouched minutes must be bit-identical');
  if(edited.report.performance?.patchCount)
    assert.ok(changedSeconds.length<=Math.ceil(edited.report.renderedSeconds)+1,'unexpected changes beyond the local repair');
  console.log(JSON.stringify({type:'verify-local-edit',frames:after.frames,changedSeconds}));
}

const editTime=seconds>660?649:15;
async function verify(){
  const source=streamHashes(file,{original:true});
  let cold;
  for(const {report,files} of checks){
    const [clean,baked]=[streamHashes(files[0]),streamHashes(files[1],{baked:true})];
    if(report.cleanCopy)assert.equal(clean.video,source.video,'unexpected modification of copied clean video');
    if(report.audioCopy)for(const part of [clean,baked])assert.equal(part.audio,source.audio,'audio copy mismatch');
    cold??=baked.video;
    let comparison;
    if(report.type==='warm'){
      assert.equal(report.tracks[1].frames,checks[0].report.tracks[1].frames);
      if(baked.video!==cold)comparison=await compareImages(checks[0].files[1],files[1],report.tracks[1].frames);
    }
    console.log(JSON.stringify({type:'verify',run:report.type,cleanMatchesInput:clean.video===source.video,
      audioMatchesInput:clean.audio===source.audio&&baked.audio===source.audio,
      ...(values.edits?{overlayMatchesRestoredWithoutSEI:baked.video===cold}:{overlayMatchesColdWithoutSEI:baked.video===cold}),comparison}));
  }
  if(values.edits)await verifyLocalEdit(checks[0],checks[1],editTime);
}

async function prepare(session,type) {
  const start=performance.now(),unique=new Set([...media.renderCache.entries.values()].map(entry=>entry.key));
  let initial,renderCalls=0,patchCount=0,patchSeconds=0;
  for(let n=0;n<=Math.ceil(seconds/60)+2;n++){
    const result=await media.prepareNext(session.id,{onProgress:r=>initial??=r.preparedSeconds});
    renderCalls+=result.performance?.stages.render?.count||0;
    patchCount+=result.patchCount||0;patchSeconds+=result.patchSeconds||0;
    if(result.done){
      const added=[...media.renderCache.entries.values()].filter(entry=>!unique.has(entry.key));
      const report={type,elapsedMs:Math.round(performance.now()-start),initial,renderCalls,patchCount,patchSeconds,
        preparedSeconds:result.preparedSeconds,addedBlocks:added.length,
        ...(added.length<=12?{editedRanges:added.map(e=>[e.spec.startMs/1000,e.spec.endMs/1000])}:{})};
      console.log(JSON.stringify(report));
      return report;
    }
  }
  assert.fail('preparation did not finish');
}

// Start with a prepared recording and no published files. Measure cache
// repairs separately from a new MP4 write, including a change at a boundary.
async function editReplay(session,work) {
  const id=session.id,save=patch=>store.saveEdit(id,{...store.edit(id),...patch});
  const row=store.get('SELECT id,user FROM danmaku WHERE session=? AND time>=22 ORDER BY time LIMIT 1',id);
  const manual={id:'custom-00000000-0000-4000-8000-000000000001',user:'手动',time:seconds>=300?221:41,text:'新增一条弹幕'};
  await prepare(session,'initial');
  save({customMessages:[manual]});
  assert.ok((await prepare(session,'insert')).addedBlocks<=1);
  save({messageEdits:{[row.id]:{user:row.user,text:'这是一条修改过的长弹幕，检查后面的两小时是否还保持原位。'}}});
  assert.ok((await prepare(session,'correction')).addedBlocks<=1);
  const boundary=Math.max(60,Math.floor(seconds/120)*60);
  save({customMessages:[{...manual,time:boundary-1}]});
  assert.ok((await prepare(session,'move')).addedBlocks<=3);
  save({messageEdits:{},customMessages:[]});
  assert.equal((await prepare(session,'undo')).renderCalls,0);
  await measure(session,work,'restored');
  save({customMessages:[{...manual,time:editTime}]});
  await measure(session,work,'newEdit');
}

async function measure(session,work,type){
  const start=performance.now();
  const job=await media.enqueue(session.id,{scope:'full',mode:'dual',exportDirectory:path.join(dir,'exports')},values.manual?{}:{autoPost:session.id});
  await work();
  const elapsedMs=Math.round(performance.now()-start);
  const result=store.get('SELECT * FROM jobs WHERE id=?',job.id);
  assert.equal(result.status,'done',result.error);
  const data=JSON.parse(result.data);
  const tracks=[result.file,data.output.danmakuFile].map((name,index)=>{
    const output=JSON.parse(exec(ffprobe,'-show_entries','stream=codec_type,codec_name,width,height,nb_frames,r_frame_rate,duration,start_time','-of','json',name));
    const v=output.streams.find(s=>s.codec_type==='video'),a=output.streams.find(s=>s.codec_type==='audio');
    assert.ok(a&&v&&Math.abs(v.duration-seconds)<.12&&Math.abs(a.duration-seconds)<.16);
    assert.equal(v.width+'x'+v.height,size);
    assert.equal(v.r_frame_rate,index?'60/1':'30/1');
    assert.ok(Math.abs(Number(v.nb_frames)-seconds*(index?60:30))<=1,'unexpected video frame count');
    return {frames:Number(v.nb_frames),videoSeconds:Number(v.duration),audioSeconds:Number(a.duration)};
  });
  const report={type,trigger:values.manual?'manual':'automatic',seconds,size,gifts:data.gifts?.length||0,icons:Object.keys(data.giftIcons||{}).length,
    elapsedMs,realtime:Math.round(seconds*100000/elapsedMs)/100,encoder:data.encoder,
    cleanCopy:!!data.cleanStreamCopy,audioCopy:!!data.audioStreamCopy,split:!!data.overlaySplitParts,
    reusedSeconds:data.reusedVideoSeconds,renderedSeconds:data.renderedVideoSeconds,tracks,performance:data.performance};
  if(values.verify)checks.push({report,files:[result.file,data.output.danmakuFile]});
  console.log(JSON.stringify(report));
}

try{
  exec(ffmpeg,'-f','lavfi','-i','testsrc2=size='+size+':rate=30','-t','60','-an','-c:v','libx264',
    '-bf','0','-g','60','-preset','veryfast','-crf','23','-pix_fmt','yuv420p','-y',fixture);
  exec(ffmpeg,'-stream_loop','-1','-i',fixture,'-f','lavfi','-i','sine=frequency=481:sample_rate=48000',
    '-t',String(seconds),'-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','aac','-f','flv','-y',file);
  store=new Store(path.join(dir,'data'));store.projectRoot=dir;
  media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:values.software?'software':'auto',
    renderCacheOptions:{maxBytes:Infinity}});
  const work=media.work.bind(media);media.work=()=>{};
  const session=store.createSession({status:'finished',title:'隔离测试'});
  const source=store.addSource(session.id,file,0,'2026-12-01T00:00:00Z',true);
  ingest=new Ingestor(store);
  await fs.writeFile(source.xml,'<i>'+Array.from({length:seconds*3},(_,n)=>
    '<d p="'+(n/3+.1)+',1,25,16777215,0,0,0,0">保持滚动弹幕与画面 '+n+'</d>').join('')+'</i>');
  for(let n=0;n<50000&&store.sources(session.id)[0].closed!==2;n++)await ingest.tick();
  assert.equal(store.sources(session.id)[0].closed,2);
  const urls=Array.from({length:icons},(_,i)=>'https://i0.hdslb.com/bfs/live/test-gift-'+i+'.png');
  if(icons)exec(ffmpeg,'-f','lavfi','-i','testsrc2=size=96x96:rate=4','-frames:v',String(icons),'-start_number','0','-c:v','png',path.join(dir,'i-%d.png'));
  for(const [i,url] of urls.entries())store.run('INSERT INTO gift_icons VALUES(?,?,?)',giftIconKey(url),await fs.readFile(path.join(dir,'i-'+i+'.png')),Date.now());
  for(let i=0;icons&&i*.83+.25<seconds;i++)saveGift(store,giftFromXml('gift',{ts:String(i*.83+.25),user:'用户'+i%9,giftname:'道具'+i%icons,
    platform:'douyin',giftcount:String(i+1),total_price:'198',icon:urls[i%icons]},source,i+1));
  store.giftIcons=new GiftIcons(store,{ffmpeg,request:()=>assert.fail('network disabled in benchmark')});
  store.setting('gift-style',{...DEFAULT_GIFT_STYLE,export:!!icons,giftHeight:20});
  if(values.edits)await editReplay(session,work);
  else await measure(session,work,'cold');
  if(values.warm){
    await prepare(session,'prepare');
    await measure(session,work,'warm');
    if(icons){
      const early=store.get('SELECT id,name FROM gift_events WHERE session=? AND time>21 AND time<22',session.id);
      const changed=store.run("UPDATE gift_events SET name='只改一条' WHERE session=? AND time>21 AND time<22",session.id);
      assert.equal(changed.changes,1);
      await measure(session,work,'edited');
      if(values.tail&&seconds>=180){
        store.run('UPDATE gift_events SET name=? WHERE id=?',early.name,early.id);
        const boundary=Math.floor((seconds-1)/60)*60;
        const near=store.get('SELECT id,time FROM gift_events WHERE session=? AND time<? ORDER BY time DESC LIMIT 1',session.id,boundary);
        assert.ok(near.time>boundary-1);
        store.run("UPDATE gift_events SET name='尾部校对' WHERE id=?",near.id);
        await measure(session,work,'tail');
      }
    }
  }
  if(values.verify)await verify();
}finally{
  media?.close();await media?.waitForSaves();await media?.renderCache.close();
  ingest?.stop();store?.giftIcons?.close();store?.close();
  await fs.rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100});
}
