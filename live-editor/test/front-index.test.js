import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import {frontIndexBytes,writeFrontIndex} from '../server/export-encoding.js';
import {mp4Complete} from '../server/export-publication.js';

test('index reservations are bounded to long supported picture clocks; only capacity errors retry the final mux',async()=>{
  assert.equal(frontIndexBytes(60,60,true),0);
  assert.equal(frontIndexBytes(3600,29.97,true),0);
  assert.equal(frontIndexBytes(Infinity,60,true),0);
  assert.equal(frontIndexBytes(86400,60,true),0);
  assert.ok(frontIndexBytes(3600,60,true)>frontIndexBytes(3600,60,false));
  assert.ok(frontIndexBytes(3600,60,true,1)>frontIndexBytes(3600,60,true));
  assert.equal(frontIndexBytes(18000,60,true,1),0);
  const calls=[],operation={},media={exportContext:{getStore:()=>operation}};
  await writeFrontIndex(media,2000,async flags=>{
    calls.push(flags);
    if(calls.length===1)throw Error('reserved_moov_size is too small, needed 50 additional');
  });
  assert.deepEqual(calls,[['-moov_size','2000'],['-movflags','+faststart']]);
  assert.equal(operation.indexFallback,true);
  for(const failure of [Object.assign(Error('reserved_moov_size is too small'),{code:'ENOSPC'}),new Error('No space left on device'),new Error('could not open input'),Object.assign(Error('reserved_moov_size is too small'),{name:'AbortError'})]){
    let attempts=0;
    await assert.rejects(writeFrontIndex(media,4000,async()=>{attempts++;throw failure;}),error=>error===failure);
    assert.equal(attempts,1);
  }
});

test('a five-minute MP4 keeps the index at the front and exactly preserves all packet contents and timestamps',async t=>{
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-front-index-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',probe=process.env.FFPROBE_PATH||'ffprobe';
  const exec=(bin,...args)=>execFileSync(bin,['-v','error',...args],{cwd:root,encoding:'utf8',maxBuffer:16*1024**2});
  exec(ffmpeg,'-f','lavfi','-i','color=black:size=64x64:rate=60','-f','lavfi','-i','anullsrc=r=48000:cl=stereo',
    '-t','300','-c:v','libx264','-threads','2','-preset','ultrafast','-g','120','-bf','0','-c:a','aac','-y','source.mp4');
  const mux=(out,flags)=>exec(ffmpeg,'-copyts','-i','source.mp4','-map','0:v:0','-map','0:a:0','-c','copy','-movie_timescale','60000',...flags,'-y',out);
  const operation={};
  await writeFrontIndex({exportContext:{getStore:()=>operation}},frontIndexBytes(300,60,true),flags=>mux('new.mp4',flags));
  assert.ok(operation.frontIndexBytes);
  mux('standard.mp4',['-movflags','+faststart']);
  const data=await fs.readFile(path.join(root,'new.mp4'));
  await mp4Complete(path.join(root,'new.mp4'),data.length);
  assert.ok(data.indexOf('moov')>=0&&data.indexOf('moov')<data.indexOf('mdat'));
  const packets=f=>exec(probe,'-show_packets','-show_data_hash','sha256','-show_entries','packet=stream_index,pts,dts,duration,data_hash','-of','compact',f);
  const standard=packets('standard.mp4'),optimized=packets('new.mp4');
  assert.ok(standard.length>100000);assert.ok(standard===optimized);
});
