import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {Store} from '../server/store.js';
import {Media} from '../server/media.js';
import {Ingestor} from '../server/ingest.js';
import {DanmakuStylePreview,stylePreviewBackground,stylePreviewMessages,stylePreviewEvents,stylePreviewMotion,stylePreviewTime,STYLE_PREVIEW_WIDTH,STYLE_PREVIEW_HEIGHT,STYLE_MOTION_WIDTH,STYLE_MOTION_HEIGHT} from '../server/danmaku-style-preview.js';
import {layoutComments} from '../server/render-plan.js';
import {danmakuGeometry,DANMAKU_SIZE_STEPS} from '../shared/danmaku-style.js';
import {videoGeometryFilter} from '../server/export-encoding.js';

// Bound the test process even if a decoder stops responding. Keep the
// original pixel and timing assertions, including on slower CI machines.
function runTool(binary,args){
  try{
    return execFileSync(binary,args,{timeout:30000,killSignal:'SIGKILL',windowsHide:true,maxBuffer:16*1024*1024});
  }catch(error){
    if(error.code!=='ETIMEDOUT')throw error;
    throw new Error(`Preview test timed out after 30s: ${path.basename(binary)} ${args.join(' ')}`,{cause:error});
  }
}

async function decodePreview(ffmpeg,root,bytes,format){
  // Avoid simultaneously feeding a PNG and draining a large raw frame through
  // synchronous pipes. Each test owns its temporary directory and runs serially.
  const file=path.join(root,'preview-frame.png');
  await fs.writeFile(file,bytes);
  return runTool(ffmpeg,['-v','error','-i',file,'-frames:v','1','-f','rawvideo','-pix_fmt',format,'pipe:1']);
}

async function previewManifest(assets,name){
 await fs.writeFile(path.join(assets,'..','asset-manifest.json'),JSON.stringify({'src/assets/danmaku-style-preview.webp':{file:'assets/'+name}}));
}
test('current build manifest selects its background despite older Windows upgrade assets',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'style-assets-')),assets=path.join(root,'assets');await fs.mkdir(assets);
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 for(const name of ['danmaku-style-preview-old.png','danmaku-style-preview-stale.webp','danmaku-style-preview-current.webp'])await fs.writeFile(path.join(assets,name),name);
 await previewManifest(assets,'danmaku-style-preview-current.webp');
 assert.equal(await stylePreviewBackground(assets),path.join(assets,'danmaku-style-preview-current.webp'));
 await previewManifest(assets,'../outside.webp');await assert.rejects(stylePreviewBackground(assets),/背景资源/);
 await previewManifest(assets,'danmaku-style-preview-missing.webp');await assert.rejects(stylePreviewBackground(assets),/背景资源/);
 await fs.writeFile(path.join(root,'asset-manifest.json'),'broken');await assert.rejects(stylePreviewBackground(assets),/背景资源/);
});
test('sample count follows density and export layouts honor the captured per-second rate',()=>{
  const events=stylePreviewEvents(50,{size:0.6,opacity:100});assert.equal(events.length,50);
  assert.equal(stylePreviewEvents(7,{size:5,opacity:60}).length,7);
  assert.ok(events.filter(event=>event.y>STYLE_PREVIEW_HEIGHT/2).length>15);
  const raw=Array.from({length:50},(_,index)=>({id:String(index),time:index*.01,type:'d',text:'unique '+index}));
  assert.equal(layoutComments(raw,{rate:8}).length,8);assert.equal(layoutComments(raw,{rate:50}).length,50);
});
test('all preset sizes and densities retain every chosen sample, including wide fonts and clipped long text',()=>{
  for(const size of DANMAKU_SIZE_STEPS)for(const font of [null,{advanceRatio:3.5}]){
    const full=stylePreviewEvents(50,{size,opacity:100},font);
    assert.equal(full.length,50);
    for(const rate of [1,7,17,50]){
      const events=stylePreviewEvents(rate,{size,opacity:100},font);
      assert.equal(events.length,rate);
      assert.deepEqual(events,full.filter(event=>Number(event.id)<rate));
      const rects=events.map(e=>({...e,left:Math.max(0,STYLE_PREVIEW_WIDTH+e.time*e.speed),right:Math.min(STYLE_PREVIEW_WIDTH,STYLE_PREVIEW_WIDTH+e.time*e.speed+e.textWidth)}));
      for(const a of rects)assert.ok(a.right>a.left,`size ${size}, sample ${a.id} enters the preview`);
    }
  }
});
test('one-round motion preserves scrolling speed across frame rates and includes the last sample exiting',()=>{
  for(const speed of [.5,1,2]){
    const slow=stylePreviewMotion(50,{size:.6,opacity:100,speed,fps:30});
    const smooth=stylePreviewMotion(50,{size:.6,opacity:100,speed,fps:60});
    assert.deepEqual(slow.events,smooth.events);
    assert.equal(slow.events.length,50);
    for(const event of slow.events)assert.ok(Math.abs(event.end-event.time-6/speed)<1e-9);
    for(const [motion,fps] of [[slow,30],[smooth,60]]){
      const lastEnd=Math.max(...motion.events.map(event=>event.end));
      assert.ok((motion.frames-1)/fps>=lastEnd);
      assert.ok(motion.frames/fps<lastEnd+2/fps);
    }
  }
});
test('motion preview encodes the selected FPS, plays through the full round, and cleans up cancelled renders',async t=>{
  const ffmpeg=process.env.FFMPEG_PATH,ffprobe=process.env.FFPROBE_PATH;
  if(!ffmpeg||!ffprobe){t.skip('FFmpeg runtime is unavailable');return;}
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-style-motion-')),store=new Store(path.join(root,'data'));
  const media=new Media(store,{ffmpeg,ffprobe});
  t.after(async()=>{media.close();await media.waitForSaves();store.close();await fs.rm(root,{recursive:true,force:true});});
  const assets=path.join(root,'assets');await fs.mkdir(assets);
  runTool(ffmpeg,['-v','error','-f','lavfi','-i','color=c=black:size=1672x942','-vf','crop=1672:941:0:0:exact=1','-frames:v','1','-threads','1',path.join(assets,'danmaku-style-preview-test.png')]);
  await previewManifest(assets,'danmaku-style-preview-test.png');
  const preview=new DanmakuStylePreview(media,{imageRoot:assets});
  // Hosted macOS images may advertise an unreadable system CJK fallback.
  // Exercise the same renderer with a real, pinned font when supplied by CI.
  const font=process.env.CAIBO_TEST_FONT?await media.fonts.import(await fs.readFile(process.env.CAIBO_TEST_FONT),{select:false}):null;
  const fontId=font?.id??null;
  for(const [speed,fps] of [[.5,60],[2,30]]){
    const style={size:.6,opacity:100,speed,fps,areaTop:1/3,areaHeight:1/3},plan=stylePreviewMotion(50,style,font);
    // Validate rendered frames on slow shared runners; the HTTP production deadline remains unchanged.
    const result=await preview.render({style,rate:50,font:fontId,motion:true},AbortSignal.timeout(30000));
    assert.ok(result,'motion fixture render completed before the test deadline');
    assert.equal(result.contentType,'video/mp4');assert.equal(result.samples,50);
    const file=path.join(root,`motion-${fps}.mp4`);await fs.writeFile(file,result.bytes);
    const probe=JSON.parse(runTool(ffprobe,['-v','error','-count_frames','-show_streams','-of','json',file]));
    assert.equal(probe.streams.length,1);
    const stream=probe.streams[0];assert.equal(stream.r_frame_rate,`${fps}/1`);assert.equal(Number(stream.nb_read_frames),plan.frames);
    const frame=time=>runTool(ffmpeg,['-v','error','-ss',String(time),'-i',file,'-frames:v','1','-f','rawvideo','-pix_fmt','gray','pipe:1']);
    const first=frame(0),middle=frame(3/speed),last=frame((plan.frames-1)/fps);
    assert.equal(first.length,STYLE_MOTION_WIDTH*STYLE_MOTION_HEIGHT);assert.equal(last.length,first.length);
    assert.ok(!first.some(value=>value>50));assert.ok(middle.some(value=>value>50));assert.ok(!last.some(value=>value>50),'last sample has completely left the preview');
    assert.ok(!middle.subarray(0,STYLE_MOTION_WIDTH*Math.floor(STYLE_MOTION_HEIGHT/3)).some(value=>value>50),'motion stays below the area top');
    assert.ok(!middle.subarray(STYLE_MOTION_WIDTH*Math.ceil(STYLE_MOTION_HEIGHT*2/3)).some(value=>value>50),'motion stays above the area bottom');
  }
  const controller=new AbortController(),render=preview.render({style:{size:.6,opacity:100,speed:.5,fps:60},rate:50,font:fontId,motion:true},controller.signal);
  while(!media.children.size&&preview.busy)await new Promise(resolve=>setTimeout(resolve,10));
  const [workspace]=media.temporaryWorkspaces.active.values();
  assert.equal(workspace.data.sessionId,undefined);
  controller.abort();assert.equal(await render,null);
  assert.equal(preview.busy,false);assert.equal(media.children.size,0);assert.deepEqual(await fs.readdir(media.temporaryRoot),[]);
  await assert.rejects(preview.render({style:{size:.6,opacity:100},rate:50,motion:'yes'}),/参数无效/);
});
test('preview uses actual export rendering, zero opacity preserves the exact background and temporary files are removed',async t=>{
  const ffmpeg=process.env.FFMPEG_PATH||path.resolve('../../程序组件/runtime/ffmpeg/ffmpeg.exe');
  try{await fs.access(ffmpeg);}catch{t.skip('FFmpeg is unavailable');return;}
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-style-preview-')),store=new Store(path.join(root,'data'));
  const media=new Media(store,{ffmpeg,ffprobe:process.env.FFPROBE_PATH||'unused'});
  t.after(async()=>{media.close();await media.waitForSaves();store.close();await fs.rm(root,{recursive:true,force:true});});
  const assets=path.join(root,'assets');await fs.mkdir(assets);const background=path.join(assets,'danmaku-style-preview-test.webp');
  await fs.copyFile(fileURLToPath(new URL('../src/assets/danmaku-style-preview.webp',import.meta.url)),background);
  await previewManifest(assets,'danmaku-style-preview-test.webp');
  const preview=new DanmakuStylePreview(media,{imageRoot:assets});
  const decode=bytes=>decodePreview(ffmpeg,root,bytes,'rgb24');
  const signal=AbortSignal.timeout(15000),hiddenResult=await preview.render({style:{size:1.5,opacity:0},rate:17,font:null},signal),hidden=hiddenResult.bytes;
  assert.equal(hiddenResult.samples,stylePreviewEvents(17,{size:1.5,opacity:0}).length);
  assert.equal(hidden.readUInt32BE(16),STYLE_PREVIEW_WIDTH);assert.equal(hidden.readUInt32BE(20),STYLE_PREVIEW_HEIGHT);
  const normalized=runTool(ffmpeg,['-v','error','-i',background,'-vf',videoGeometryFilter({width:1672,height:941,sampleAspectRatio:'1:1'},STYLE_PREVIEW_WIDTH,STYLE_PREVIEW_HEIGHT)+',format=yuv420p','-frames:v','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1']);
  const decodedHidden=await decode(hidden);
  assert.deepEqual(decodedHidden,normalized);
  const shown=await preview.render({style:{size:1.5,opacity:60},rate:17,font:null},signal);assert.notDeepEqual(await decode(shown.bytes),decodedHidden);
  assert.equal(media.children.size,0);assert.deepEqual(await fs.readdir(media.temporaryRoot),[]);
  preview.busy=true;await assert.rejects(preview.render({style:{size:0.6,opacity:100},rate:50,font:null},signal),{status:409});
});
test('preview and real H264 export retain matching glyph positions across both image halves, size, opacity and imported fonts',async t=>{
  const ffmpeg=process.env.FFMPEG_PATH,ffprobe=process.env.FFPROBE_PATH;
  if(!ffmpeg||!ffprobe){t.skip('FFmpeg runtime is unavailable');return;}
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-style-export-')),store=new Store(path.join(root,'data'));
  const media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});media.work=async()=>{};
  t.after(async()=>{media.close();await media.waitForSaves();store.close();await fs.rm(root,{recursive:true,force:true});});
  const run=args=>runTool(ffmpeg,['-v','error',...args]);
  const assets=path.join(root,'assets');await fs.mkdir(assets);
  run(['-f','lavfi','-i','color=c=black:size=1672x942','-vf','crop=1672:941:0:0:exact=1','-frames:v','1','-threads','1',path.join(assets,'danmaku-style-preview-test.png')]);
  const footage=path.join(root,'source.flv');run(['-f','lavfi','-i','color=c=black:size=1672x940:rate=60','-t','6','-c:v','libx264','-preset','ultrafast','-g','60','-pix_fmt','yuv420p',footage]);
  const session=store.createSession({status:'finished'});store.addSource(session.id,footage,0,session.created,true);
  const ingestor=new Ingestor(store);for(let i=0;i<3;i++)await ingestor.tick();
  await previewManifest(assets,'danmaku-style-preview-test.png');
  const preview=new DanmakuStylePreview(media,{imageRoot:assets});
  let imported=null;
  const fontPath=process.platform==='darwin'?'/System/Library/Fonts/Supplemental/Arial.ttf':path.join(process.env.WINDIR||'C:\\Windows','Fonts','arial.ttf');
  try{imported=await media.fonts.import(await fs.readFile(fontPath),'Arial.ttf',{select:false});}catch{}
  const scenarios=[{size:.6,opacity:100,font:null},{size:1.5,opacity:60,font:null},{size:2,opacity:100,font:null},{size:5,opacity:100,font:null},{size:.6,opacity:100,font:null,areaTop:1/3,areaHeight:1/3},{size:5,opacity:100,font:null,areaTop:1/3,areaHeight:1/3},...(imported?[{size:.6,opacity:100,font:imported.id}]:[])];
  for(const scenario of scenarios){
    const {font:fontId,...style}=scenario,rate=50,font=await media.fonts.selection(fontId);
    const plan=await media.renderer.describe(session.id,{danmakuStyle:style,danmakuPerSecond:rate,font});
    plan.layout=layoutComments(stylePreviewMessages(rate,style,font),{rate,width:plan.profile.width,height:plan.profile.height,style,font});
    const time=stylePreviewTime(style,font);
    assert.deepEqual(stylePreviewEvents(rate,style,font),plan.layout.filter(event=>event.time<=time&&event.end>time).map(event=>({...event,time:event.time-time,end:event.end-time})));
    const rendered=await preview.render({style,rate,font:fontId},AbortSignal.timeout(15000)),file=path.join(root,`output-${style.size}-${fontId||'default'}.mp4`);
    await media.renderer.renderVideo(plan,plan.sources[0],time,time+1/60,file);
    const expected=await decodePreview(ffmpeg,root,rendered.bytes,'gray');
    const actual=run(['-i',file,'-frames:v','1','-f','rawvideo','-pix_fmt','gray','pipe:1']);
    const closeToInk=(pixels,i,x)=>[i-STYLE_PREVIEW_WIDTH,i,i+STYLE_PREVIEW_WIDTH].some(center=>
      pixels[center]>50||x>0&&pixels[center-1]>50||x+1<STYLE_PREVIEW_WIDTH&&pixels[center+1]>50);
    let union=0,intersection=0,lower=0,error=0,expectedInk=0,actualInk=0,nearExpected=0,nearActual=0;
    for(let i=0;i<expected.length;i++){
      const a=expected[i]>50,b=actual[i]>50,x=i%STYLE_PREVIEW_WIDTH;
      // Rasterizing an imported thin glyph after a subpixel move or H.264
      // encode can move a thresholded edge by one pixel. Check ink size as
      // well as positions, so tolerance cannot hide a font-scale regression.
      if(a){expectedInk++;if(b||closeToInk(actual,i,x))nearExpected++;}
      if(b){actualInk++;if(a||closeToInk(expected,i,x))nearActual++;}
      if(a||b){union++;if(a&&b)intersection++;error+=Math.abs(expected[i]-actual[i]);}
      if(b&&i>=STYLE_PREVIEW_WIDTH*STYLE_PREVIEW_HEIGHT/2)lower++;
    }
    const overlap=intersection/union;
    t.diagnostic(`size=${style.size}, opacity=${style.opacity}, font=${fontId?'imported':'default'}, bright mask overlap=${(overlap*100).toFixed(2)}%, mean glyph error=${(error/union).toFixed(2)}, lower-half pixels=${lower}`);
    assert.ok(union>100);assert.ok(lower>100);assert.ok(overlap>.89,`preview/export mask overlap ${overlap}`);assert.ok(error/union<12);
    const nearest=Math.min(nearExpected/expectedInk,nearActual/actualInk);
    assert.ok(nearest>.95,`preview/export ink within one pixel: ${nearest}`);
    const areaDifference=Math.abs(expectedInk-actualInk)/Math.max(expectedInk,actualInk);
    assert.ok(areaDifference<.06,`preview/export glyph area differs by ${areaDifference}`);
    if(style.areaHeight){
      for(const pixels of [expected,actual]){
        assert.ok(!pixels.subarray(0,STYLE_PREVIEW_WIDTH*Math.floor(STYLE_PREVIEW_HEIGHT*style.areaTop)).some(value=>value>50));
        assert.ok(!pixels.subarray(STYLE_PREVIEW_WIDTH*Math.ceil(STYLE_PREVIEW_HEIGHT*(style.areaTop+style.areaHeight))).some(value=>value>50));
      }
    }
  }
  // Exercise a real burst as well as the evenly spaced style examples. The
  // original dialog ends at six seconds, and a clipped tail retains its phase.
  const burstStyle={size:.6,opacity:100},burst=layoutComments(Array.from({length:50},(_,index)=>({id:String(index).padStart(2,'0'),type:'d',time:0,text:'STAGGER'})),{width:STYLE_PREVIEW_WIDTH,height:STYLE_PREVIEW_HEIGHT,style:burstStyle});
  const last=burst.at(-1);assert.equal(last.entryDelay,.49);
  const burstPlan=await media.renderer.describe(session.id,{danmakuStyle:burstStyle,danmakuPerSecond:50,font:null});burstPlan.layout=[last];
  const full=path.join(root,'staggered-full.mp4'),tail=path.join(root,'staggered-tail.mp4');
  await media.renderer.renderVideo(burstPlan,burstPlan.sources[0],0,6,full);
  await media.renderer.renderVideo(burstPlan,burstPlan.sources[0],2,2+1/60,tail);
  assert.equal((await media.probe(full)).frames,360);
  const at=time=>run(['-ss',String(time),'-i',full,'-frames:v','1','-f','rawvideo','-pix_fmt','gray','pipe:1']);
  assert.equal(at(.25).some(value=>value>50),false,'burst follower stays outside before its entry');
  assert.equal(at(.8).some(value=>value>50),true,'burst follower appears after its entry');
  const whole=at(2),clipped=run(['-i',tail,'-frames:v','1','-f','rawvideo','-pix_fmt','gray','pipe:1']);
  let union=0,intersection=0;for(let i=0;i<whole.length;i++){const a=whole[i]>50,b=clipped[i]>50;if(a||b){union++;if(a&&b)intersection++;}}
  assert.ok(intersection/union>.94,`staggered full/tail mask overlap ${intersection/union}`);
  t.diagnostic(`staggered 0.49s follower: full/tail overlap ${(intersection/union*100).toFixed(2)}%; duration 360 frames at 60 FPS`);
  assert.equal(media.children.size,0);assert.deepEqual(await fs.readdir(media.temporaryRoot),[]);
});
