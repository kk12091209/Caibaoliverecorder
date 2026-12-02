import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {deferRecordingRoute,openRecordingInput} from '../server/recording-input.js';
import {tags} from '../server/storage-files.js';
import {flvTag} from './helpers/source-stream-fixture.js';

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg';
const base='https://cdn.example/';
const candidate={url:base+'radio',protocol:'flv',radio:true};
const metadata={radio:true,streams:[candidate]};
const options=request=>({platform:'douyin',request,ffmpeg,referer:base,userAgent:'test',streamUrl:url=>url,streamRedirect:url=>url});
const command=(args,input)=>execFileSync(ffmpeg,['-hide_banner','-v','error',...args],{input,maxBuffer:8*1024*1024});
const audio=()=>command(['-f','lavfi','-i','sine=frequency=410:sample_rate=48000:duration=2','-c:a','aac','-f','flv','pipe:1']);
const audioPackets=flv=>tags(flv.subarray(13)).items.filter(({tag})=>tag[0]===8 && tag[12]===1)
  .map(({tag})=>createHash('sha256').update(tag.subarray(13,-4)).digest('hex'));
async function collect(input) {
  try {
    const all=[];
    for await(const batch of input.frames)all.push(...batch);
    return Buffer.concat(all);
  }finally{await input.close();}
}

test('known Douyin audio-only FLV gains editable video while every original AAC packet is retained',async()=>{
  const source=audio();
  const cropped={...candidate,cameraLayout:{width:128,height:128}};
  const input=await openRecordingInput({...metadata,streams:[cropped]},options(async()=>new Response(source)),new AbortController().signal);
  assert.equal(input.syntheticRadioVideo,true);
  assert.equal(input.candidate.cameraLayout,null);
  assert.deepEqual(cropped.cameraLayout,{width:128,height:128});
  const out=await collect(input);
  assert.equal(out[4],5);
  assert.deepEqual(audioPackets(out),audioPackets(source));
  assert.ok(tags(out.subarray(13)).items.some(({tag})=>tag[0]===9 && tag[12]===1));
  command(['-f','flv','-i','pipe:0','-f','null','-'],out);
});

test('a room label or missing video packets alone cannot synthesize video',async()=>{
  const source=audio(),signal=new AbortController().signal;
  const signalledVideo=Buffer.from(source);signalledVideo[4]=5;
  for(const [room,platform,bytes] of [
    [{streams:[candidate]},'douyin',source],[{radio:true,streams:[{...candidate,radio:false}]},'douyin',source],
    [metadata,'xiaohongshu',source],[metadata,'douyin',signalledVideo],
  ]){
    await assert.rejects(openRecordingInput(room,{...options(async()=>new Response(bytes)),platform},signal),{code:'RECORDING_INPUT_UNAVAILABLE'});
  }
});

test('radio accepts bounded normalized owner avatars and falls back when the portrait is unavailable',async()=>{
  const source=audio(),avatarUrl='https://p.douyinpic.com/portrait.png';
  const png=command(['-f','lavfi','-i','color=red:s=128x128','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1']);
  for(const available of [true,false]){
    let fetched=0;
    const request=async(url,init)=>{
      if(url===candidate.url)return new Response(source);
      assert.equal(url,avatarUrl);assert.equal(init.redirect,'error');
      assert.equal(new Headers(init.headers).has('Cookie'),false);
      fetched++;
      return available?new Response(png):new Response(null,{status:404});
    };
    const input=await openRecordingInput({...metadata,avatarUrl},options(request),new AbortController().signal);
    const out=await collect(input);
    assert.equal(fetched,1);
    const [r,g,b]=command(['-f','flv','-i','pipe:0','-an','-frames:v','1','-vf','crop=2:2:360:640,scale=1:1',
      '-pix_fmt','rgb24','-f','rawvideo','pipe:1'],out);
    assert.equal(r>g+60&&r>b+60,available);
    assert.deepEqual(audioPackets(out),audioPackets(source));
  }
});

test('a new native video track ends an audio-only rendition after flushing its AAC prefix',async()=>{
  const source=audio();
  const body=new ReadableStream({start(controller){
    controller.enqueue(source);
    controller.enqueue(flvTag(9,2100,24,{header:true}));
    controller.close();
  }});
  const input=await openRecordingInput(metadata,options(async()=>new Response(body)),new AbortController().signal);
  const written=[];
  try {
    await assert.rejects(async()=>{for await(const frames of input.frames)written.push(...frames);},/新增视频/);
  } finally {await input.close();}
  assert.deepEqual(audioPackets(Buffer.concat(written)),audioPackets(source));
});

test('known radio carrying native black video takes the original video path',async()=>{
  const source=command(['-f','lavfi','-i','color=black:size=96x160:rate=10:duration=1',
    '-f','lavfi','-i','sine=duration=1','-c:v','libx264','-threads:v','1','-bf','0','-c:a','aac',
    '-flvflags','no_sequence_end','-f','flv','pipe:1']);
  const adapter={...options(async()=>new Response(source)),ffmpeg:''}; // No visualization process is available.
  const input=await openRecordingInput(metadata,adapter,new AbortController().signal);
  assert.equal(input.syntheticRadioVideo,undefined);
  const out=await collect(input);
  const media=flv=>tags(flv.subarray(13)).items.filter(({tag})=>tag[0]===9||tag[0]===8).map(({tag})=>tag.subarray(11,-4));
  assert.deepEqual(media(out),media(source));
});

test('HLS visualizes only a declared audio rendition, preserving original AAC packets',async()=>{
  const source=audio();
  const ts=command(['-f','flv','-i','pipe:0','-c:a','copy','-f','mpegts','pipe:1'],source);
  for(const declaration of ['candidate','master','none']){
    const route={...candidate,protocol:'hls',audioOnly:declaration==='candidate'};
    let loads=0;
    const request=async url=>{
      if(url===candidate.url && declaration==='master')return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=120000,CODECS="mp4a.40.2"\naudio.m3u8\n');
      if(url===candidate.url || url===base+'audio.m3u8'){
        const list='#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\npart.ts\n';
        return new Response(++loads===1?list:list+'#EXT-X-ENDLIST\n');
      }
      assert.equal(url,base+'part.ts');return new Response(ts);
    };
    const opening=openRecordingInput({radio:true,streams:[route]},options(request),new AbortController().signal);
    if(declaration==='none'){await assert.rejects(opening,{code:'RECORDING_INPUT_UNAVAILABLE'});continue;}
    const input=await opening;
    assert.equal(input.syntheticRadioVideo,true);
    const out=await collect(input);
    assert.deepEqual(audioPackets(out),audioPackets(source));
  }
});

test('a native HLS rendition outranks audio-only FLV until that native route has failed',async()=>{
  const native={...candidate,url:base+'video.m3u8',protocol:'hls'};
  const ao={...candidate,audioOnly:true};
  const live={radio:true,streams:[ao,native]},attempts=[],deferred=new Set();
  const source=audio();
  const ts=command(['-f','lavfi','-i','color=black:size=96x160:rate=10:duration=1',
    '-c:v','libx264','-bf','0','-threads:v','1','-f','mpegts','pipe:1']);
  let playlists=0;
  const adapter=options(async url=>{
    attempts.push(url);
    if(url===ao.url)return new Response(source);
    if(url===native.url){
      const playlist='#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nvideo.ts\n';
      return new Response(++playlists===1?playlist:playlist+'#EXT-X-ENDLIST\n');
    }
    assert.equal(url,base+'video.ts');return new Response(ts);
  });
  const signal=new AbortController().signal;
  const first=await openRecordingInput(live,adapter,signal,0,deferred);
  assert.equal(first.candidate,native);
  assert.equal(attempts.includes(ao.url),false);
  deferRecordingRoute(deferred,first.key);
  await first.close();
  attempts.length=0;
  const backup=await openRecordingInput(live,adapter,signal,0,deferred);
  assert.equal(backup.candidate,ao);
  assert.equal(backup.syntheticRadioVideo,true);
  assert.deepEqual(attempts,[ao.url]);
  await backup.close();
});

test('stopping radio interrupts an in-flight audio read and the visual encoder', {timeout:5000}, async()=>{
  const source=audio();
  const stop=new AbortController();
  let cancelled=false;
  const input=await openRecordingInput(metadata,options(async()=>new Response(new ReadableStream({
    // Enough real AAC for a first frame; the live response then stays open forever.
    start(controller){controller.enqueue(source);},
    cancel(){cancelled=true;},
  }))),stop.signal);
  assert.equal(input.syntheticRadioVideo,true);
  stop.abort();
  await input.close();
  assert.equal(cancelled,true);
});
