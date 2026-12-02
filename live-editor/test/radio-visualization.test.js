import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {radioVideoArguments} from '../server/radio-visualization.js';
import {tags} from '../server/storage-files.js';

const ffmpeg=process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe=process.env.FFPROBE_PATH || 'ffprobe';
const run=(tool,args,input)=>execFileSync(tool,['-v','error',...args],{
  input,timeout:10000,maxBuffer:16*1024*1024,windowsHide:true,
});

function audioSource() {
  const tone='if(between(t,0.6,1.6),0.55*sin(2*PI*280*t),0)';
  // Opposite-phase audio is audible in stereo but would disappear in a mono sum.
  return run(ffmpeg,['-f','lavfi','-i',"aevalsrc=exprs='"+tone+"|-"+tone+"':s=48000:d=2.3",
    '-c:a','aac','-flvflags','no_duration_filesize','-f','flv','pipe:1']);
}

function audioPackets(input) {
  const result=run(ffprobe,['-f','flv','-select_streams','a:0','-show_packets',
    '-show_data_hash','sha256','-show_entries','packet=pts,data_hash','-of','json','pipe:0'],input);
  return JSON.parse(result).packets;
}

function videoFrames(input) {
  return JSON.parse(run(ffprobe,['-f','flv','-select_streams','v:0','-show_packets','-show_streams',
    '-show_entries','stream=width,height,codec_name,avg_frame_rate:packet=pts_time,flags','-of','json','pipe:0'],input));
}

// Decode at known timestamps using output seeking; the source stream is not seekable.
function frame(input,time) {
  return run(ffmpeg,['-f','flv','-i','pipe:0','-ss',String(time),'-frames:v','1','-an',
    '-vf','scale=360:640','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],input);
}

function ringArea(pixels) {
  assert.equal(pixels.length,360*640*3);
  let active=0;
  for(let y=220;y<=420;y++) for(let x=80;x<=280;x++){
    const radiusSquared=(x-180)**2+(y-320)**2;
    if(radiusSquared<60**2 || radiusSquared>100**2)continue;
    const offset=(y*360+x)*3;
    if(pixels[offset+1]>115 && pixels[offset+2]>140)active++;
  }
  return active;
}

test('audio-only FLV produces a portrait H.264 until EOF, copying every AAC payload and timestamp',()=>{
  const source=audioSource();
  const output=run(ffmpeg,['-f','flv','-i','pipe:0',...radioVideoArguments()],source);
  const audio=audioPackets(source);
  assert.ok(audio.length>100);
  assert.deepEqual(audioPackets(output),audio);
  const payload=output.subarray(output.readUInt32BE(5)+4);
  const {items,consumed}=tags(payload);
  assert.equal(consumed,payload.length);
  assert.ok(!items.some(({tag})=>tag[0]===9 && tag[12]===2),'A synthetic end tag would mask the upstream stop reason.');
  const {packets,streams}=videoFrames(output);
  assert.equal(streams[0].codec_name,'h264');
  assert.deepEqual([streams[0].width,streams[0].height,streams[0].avg_frame_rate],[720,1280,'15/1']);
  assert.equal(+packets[0].pts_time,0);
  assert.match(packets[0].flags,/K/);
  assert.ok(Math.abs(+packets.at(-1).pts_time-audio.at(-1).pts/1000)<1/15);
  const before=ringArea(frame(output,.33)),speech=ringArea(frame(output,1)),after=ringArea(frame(output,2));
  assert.ok(speech>before+1000 && speech>after+1000,'The radial waveform expands only while the source is audible.');
});

test('one PNG on a separate pipe stays centered through the last frame without extending the audio',async t=>{
  const src=audioSource();
  const png=run(ffmpeg,['-f','lavfi','-i',
    "color=red:s=128x128,format=rgba,geq=r=235:g=32:b=26:a='255*lte(hypot(X-64,Y-64),62)'",
    '-frames:v','1','-threads','1','-c:v','png','-f','image2pipe','pipe:1']);
  const child=spawn(ffmpeg,['-v','error','-f','flv','-i','pipe:0','-f','image2pipe','-c:v','png','-i','pipe:3',
    ...radioVideoArguments({avatar:true})],{stdio:['pipe','pipe','pipe','pipe'],windowsHide:true,timeout:10000});
  t.after(()=>{if(child.exitCode===null && child.signalCode===null)child.kill();});
  const exited=once(child,'close'),parts=[],errors=[];
  child.stdout.on('data',chunk=>parts.push(chunk));
  child.stderr.on('data',chunk=>errors.push(chunk));
  child.stdin.end(src);
  child.stdio[3].end(png);
  const [code,signal]=await exited;
  assert.equal(code,0,String(signal||Buffer.concat(errors)));
  const output=Buffer.concat(parts);
  assert.deepEqual(audioPackets(output),audioPackets(src));
  const video=videoFrames(output);
  assert.ok(Math.abs(+video.packets.at(-1).pts_time-2.3)<1/15);
  const image=frame(output,2.2),center=(320*360+180)*3;
  assert.ok(image[center]>180 && image[center+1]<80 && image[center+2]<80);
  assert.ok(ringArea(frame(output,1))>ringArea(image)+1000);
});
