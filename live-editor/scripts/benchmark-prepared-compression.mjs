#!/usr/bin/env node
// Synthetic by default. --xiph accepts an offline directory containing the
// three named WebM test sequences from https://media.xiph.org/video/derf/.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {Store} from '../server/store.js';
import {Ingestor} from '../server/ingest.js';
import {Media} from '../server/media.js';
import {GiftIcons,giftIconKey} from '../server/gift-icons.js';
import {preparedEncoderArguments,checkpointEncoderArguments,softwareEncoder} from '../server/export-encoding.js';
import {DEFAULT_GIFT_STYLE} from '../shared/gifts.js';
import {DEFAULT_DANMAKU_STYLE,DANMAKU_STYLE_SETTING} from '../shared/danmaku-style.js';

const {values}=parseArgs({options:{
  sample:{type:'string',default:'chat'},rounds:{type:'string',default:'2'},vmaf:{type:'boolean'},xiph:{type:'string'}
}});
const tool=name=>fileURLToPath(new URL('../../.tools/runtime/ffmpeg/'+name+(process.platform==='win32'?'.exe':''),import.meta.url));
const ffmpeg=process.env.FFMPEG_PATH||tool('ffmpeg'),ffprobe=process.env.FFPROBE_PATH||tool('ffprobe');
const exec=(...args)=>execFileSync(ffmpeg,['-nostdin','-v','error','-y',...args.map(String)],{windowsHide:true});
const sampleNames=['chat','gifts','pan','detail','static','native30','native60'];
// Fixed sample windows around heads, not tracking or facial recognition.
const people={
  Johnny:{hash:'58e58fb9d7f980b241123b04146058b12f386f59a6a56db6f293199824772ace',regions:[[490,36,730,396]]},
  KristenAndSara:{hash:'7d32a6d6864804b986832272ed570a2e4b43552d5958fc1f614d1e7e0fbd2436',regions:[[136,120,420,460],[870,150,1138,450]]},
  FourPeople:{hash:'1e4a5df7e67ae985370321cc2c91b8595f7e3433ad8ee1e84da7a26ff5254deb',regions:[[256,186,395,384],[480,178,614,343],[797,166,937,342],[1110,128,1264,285]]}
};
if(values.xiph)sampleNames.push(...Object.keys(people));
const rounds=Number(values.rounds);
assert.ok(Number.isInteger(rounds)&&rounds>=1&&rounds<=10);
assert.ok(values.sample==='all'||sampleNames.includes(values.sample));
const round=value=>Math.round(value*1e6)/1e6;

function scene(name,rate) {
  if(name==='detail')return 'mandelbrot=size=720x1280:rate='+rate+':start_scale=4.2:end_scale=0.94:end_pts='+(rate*10)+',format=yuv420p';
  if(name==='static')return 'color=c=0x404457:size=720x1280:rate='+rate+',drawgrid=width=100:height=100:color=0x87969F@0.3:thickness=2';
  if(name==='pan')return 'testsrc2=size=1260x1440:rate='+rate+',gblur=sigma=3,crop=720:1280:x=270+257*sin(1.5*t):y=80+80*cos(t),noise=alls=5:allf=t+u:all_seed=260';
  return 'testsrc2=size=720x1280:rate='+rate;
}

// Measure every displayed frame. Count luma errors separately on the pixels
// actually altered by the overlay, so a large empty background cannot hide
// small blurry glyphs. Pipe one stack at a time instead of storing raw video.
async function compare(dir,file,frames,regions) {
  const split=values.vmaf?4:3,filters=[
    '[0:v]split='+split+'[d][ds][dp]'+(values.vmaf?'[dv]':''),
    '[1:v]split='+split+'[r][rs][rp]'+(values.vmaf?'[rv]':''),
    '[ds][rs]ssim=stats_file=ssim.log:shortest=1,nullsink',
    '[dp][rp]psnr=shortest=1,nullsink',
    ...(values.vmaf?['[dv][rv]libvmaf=log_fmt=json:log_path=vmaf.json:n_threads=2,nullsink']:[]),
    '[d][r][2:v]vstack=inputs=3:shortest=1,extractplanes=y[planes]'
  ];
  const child=spawn(ffmpeg,['-xerror','-nostats','-nostdin','-hide_banner',
    ...[file,'reference.mp4','clean.mp4'].flatMap(input=>['-threads','2','-i',input]),
    '-filter_complex_threads','2','-filter_complex',filters.join(';'),'-map','[planes]','-an',
    '-c:v','rawvideo','-threads','1','-fps_mode','passthrough','-f','rawvideo','pipe:1'],{cwd:dir,windowsHide:true});
  const finished=once(child,'close');
  let log='',used=0,decoded=0,pixels=0,error=0;
  let regionError=0,regionPixels=0;
  const count=720*1280,stack=Buffer.allocUnsafe(count*3),histogram=new Float64Array(256);
  child.stderr.on('data',data=>{log=(log+data).slice(-8192);});
  for await(const buffer of child.stdout){
    let at=0;
    while(at<buffer.length){
      const n=buffer.copy(stack,used,at);
      used+=n;at+=n;
      if(used!==stack.length)continue;
      for(let i=0;i<count;i++){
        const reference=stack[i+count];
        if(Math.abs(reference-stack[i+count*2])<8)continue;
        const delta=Math.abs(stack[i]-reference);
        histogram[delta]++;error+=delta;pixels++;
      }
      // Skip all directly overlaid pixels for the separate subject check.
      if(regions)for(const [left,top,right,bottom] of regions){
        for(let y=top;y<bottom;y++)for(let i=y*1280+left;i<y*1280+right;i++){
          if(stack[i+count]!==stack[i+count*2])continue;
          regionError+=Math.abs(stack[i]-stack[i+count]);regionPixels++;
        }
      }
      decoded++;used=0;
    }
  }
  assert.equal((await finished)[0],0,log);
  assert.equal(decoded,frames);assert.equal(used,0);assert.ok(pixels>0);
  const ssim=(await fs.readFile(path.join(dir,'ssim.log'),'utf8')).trim().split('\n')
    .map(line=>Number(line.match(/All:([\d.]+)/)?.[1])).sort((a,b)=>a-b);
  assert.equal(ssim.length,frames);assert.ok(ssim.every(Number.isFinite));
  let sum=0;
  const overlayP95=histogram.findIndex(n=>(sum+=n)>=pixels*.95);
  const psnr=Number(log.match(/average:([\d.]+)/)?.[1]);
  assert.ok(Number.isFinite(psnr),log);
  const result={decoded,ssim:round(ssim.reduce((s,v)=>s+v,0)/frames),ssimP01:ssim[Math.floor(frames*.01)],psnr,
    overlayPixels:pixels,overlayMAE:round(error/pixels),overlayP95};
  if(regions){
    assert.ok(regionPixels>0);
    result.regionPixels=regionPixels;result.regionMAE=round(regionError/regionPixels);
  }
  if(values.vmaf){
    const metrics=JSON.parse(await fs.readFile(path.join(dir,'vmaf.json'),'utf8'));
    assert.equal(metrics.frames.length,frames);
    result.vmaf=metrics.pooled_metrics.vmaf.mean;
  }
  return result;
}

async function benchmark(sample) {
  const dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-compression-'));
  const file=name=>path.join(dir,name);
  const store=new Store(file('data'));store.projectRoot=dir;
  const ingest=new Ingestor(store),media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});
  media.work=()=>{};
  try{
    const gifts=sample==='gifts',rate=sample==='native60'?60:30,fps=sample==='native30'?30:60;
    const seconds=gifts||sample==='chat'?12:10,frames=seconds*fps;
    const input=file('clip.flv'),loop=file('scene.mp4');
    const test=people[sample];
    let args;
    if(test){
      const name=path.resolve(values.xiph,sample+'_1280x720_60.webm');
      assert.equal(createHash('sha256').update(await fs.readFile(name)).digest('hex'),test.hash);
      args=['-i',name,'-vf','fps='+rate];
    }else args=['-f','lavfi','-i',scene(sample,rate)];
    exec(...args,'-t',10,'-an','-c:v','libx264','-bf',0,'-g',rate*2,
      '-preset','veryfast','-crf',23,'-pix_fmt','yuv420p',loop);
    exec('-stream_loop','-1','-i',loop,'-f','lavfi','-i','sine=frequency=481:sample_rate=48000',
      '-t',seconds+10,'-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','aac','-f','flv',input);
    store.setting(DANMAKU_STYLE_SETTING,{...DEFAULT_DANMAKU_STYLE,fps});
    const {id}=store.createSession({status:'finished',title:'本地合成素材'});
    const source=store.addSource(id,input,0,'2026-12-01T00:00:00Z',true);
    let xml='<i>';
    for(let n=0;n<(seconds+10)*3;n++)xml+='<d p="'+(n/3+.1)+',1,25,16777215,0,0,0,0">保持滚动弹幕与画面 '+n+'</d>';
    if(gifts){
      const urls=Array.from({length:6},(_,i)=>'https://i0.hdslb.com/bfs/live/fixture-'+i+'.png');
      exec('-f','lavfi','-i','testsrc2=size=96x96:rate=4','-frames:v',urls.length,'-start_number',0,'-c:v','png',file('gift-%d.png'));
      for(const [i,url] of urls.entries())store.run('INSERT INTO gift_icons VALUES(?,?,?)',giftIconKey(url),await fs.readFile(file('gift-'+i+'.png')),Date.now());
      store.giftIcons=new GiftIcons(store,{ffmpeg,request:()=>assert.fail('unexpected network request')});
      store.setting('gift-style',{...DEFAULT_GIFT_STYLE,export:true,giftHeight:20});
      for(let n=0;n*.83+.25<seconds+10;n++)xml+='<gift ts="'+(n*.83+.25)+'" platform="douyin" user="观众'+n%9+
        '" giftname="礼物'+n%6+'" giftcount="'+(n+1)+'" total_price="198" icon="'+urls[n%6]+'"/>';
    }
    await fs.writeFile(source.xml,xml+'</i>');
    for(let n=0;n<100&&store.sources(id)[0].closed!==2;n++)await ingest.tick();
    assert.equal(store.sources(id)[0].closed,2);
    const encoder={...softwareEncoder(),threads:2};
    const plan=await media.renderer.describe(id,store.edit(id),encoder);
    assert.ok(plan.layout.length>0);assert.equal(!!plan.gifts,gifts);
    assert.equal(plan.profile.reorderFrames,1);assert.equal(plan.profile.fps,fps);
    const render=async(name,args,cleanVideo=false)=>{
      const profile=args?{...plan.profile,arguments:args,reorderFrames:0}:plan.profile;
      const part={...plan,profile,cleanVideo,cpuCheckpoints:name==='cold'};
      const start=performance.now();
      const info=await media.renderer.renderVideo(part,plan.sources[0],6,6+seconds,file(name+'.mp4'));
      assert.equal(info.frames,frames);assert.equal(info.fps,fps);
      assert.equal(info.width,test?1280:720);assert.equal(info.height,test?720:1280);
      return Math.round(performance.now()-start);
    };
    // QP 0 encodes the YUV planes losslessly. Start six seconds in so the
    // chat is already scrolling when the measurement window begins.
    const reference=['-c:v','libx264','-preset','ultrafast','-threads','2','-qp','0','-pix_fmt','yuv420p',
      '-video_track_timescale','60000','-movie_timescale','60000'];
    await render('clean',reference,true);
    await render('reference',reference);
    const profiles={cold:checkpointEncoderArguments(encoder),previous:preparedEncoderArguments(encoder),current:null};
    const times={cold:[],previous:[],current:[]};
    for(let i=0;i<rounds;i++){
      const names=Object.keys(profiles);
      for(const name of i%2?names.reverse():names)times[name].push(await render(name,profiles[name]));
    }
    for(const name of Object.keys(profiles)){
      const output=file(name+'.mp4'),bytes=(await fs.stat(output)).size;
      const metrics=await compare(dir,output,frames,test?.regions);
      console.log(JSON.stringify({sample,rate,fps,seconds,name,bytes,renderMs:times[name],...metrics}));
    }
  }finally{
    media.close();await media.waitForSaves();await media.renderCache.close();ingest.stop();store.close();
    await fs.rm(dir,{force:true,recursive:true,maxRetries:3,retryDelay:100});
  }
}

for(const sample of values.sample==='all'?sampleNames:[values.sample])await benchmark(sample);
