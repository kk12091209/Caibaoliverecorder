import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {cooperativeRenderer} from '../server/dense-ass.js';
import {softwareAvcArguments} from '../server/cooperative-encoding.js';
import {preparedEncoderArguments,videoMetadata} from '../server/export-encoding.js';

const ffmpeg=fileURLToPath(new URL('../../.tools/runtime/ffmpeg/ffmpeg',import.meta.url));
const ffprobe=ffmpeg.replace(/ffmpeg$/,'ffprobe');
const encoder={hardware:true,id:'h264_videotoolbox',args:['-allow_sw','0','-q:v','65']};
const tool=cooperativeRenderer({ffmpeg},{codec:'h264',pixelFormat:'yuv420p',videoStreams:1,audioStreams:0});

// Encode past both the 32-frame counter wrap and a second IDR. Require
// every decoded picture, including pictures on either side of both joins.
for(const [size,level] of [['720x1280','3.2'],['1920x1080','4.2']]){
  test('native Mac encoders share one AVC configuration and decoded '+size+' joins are exact',
    {timeout:90000,skip:!tool},async t=>{
      const cwd=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-cooperative-test-'));
      t.after(()=>fs.rm(cwd,{recursive:true,force:true}));
      const run=(exe,...args)=>execFileSync(exe,['-v','error',...args],{cwd,windowsHide:true}).toString();
      const info=file=>videoMetadata(JSON.parse(run(ffprobe,'-show_streams','-show_data_hash','sha256','-of','json',file)).streams);
      const frames=(name,start,count)=>{
        const result=run(ffmpeg,'-xerror',...(start?['-ss',String(start)]:[]),'-i',name,'-map','0:v:0','-an',
          ...(count?['-frames:v',String(count)]:[]),'-pix_fmt','yuv420p','-f','framehash','-hash','sha256','-');
        return result.trim().split('\n').filter(line=>line.startsWith('0,')).map(line=>line.split(',').at(-1).trim());
      };
      run(ffmpeg,'-f','lavfi','-i','testsrc2=size='+size+':rate=30','-frames:v','66','-c:v','libx264','-bf','0',
        '-preset','ultrafast','-g','30','-pix_fmt','yuv420p','-f','flv','source.flv');
      const draw=(opts,file)=>run(tool,'-threads','2','-i','source.flv','-map','0:v:0','-an',
        '-vf','fps=60,setsar=1',...opts,'-frames:v','132','-r','60',file);
      draw([...preparedEncoderArguments(encoder),'-profile:v','high','-level:v',level],'mac.mp4');
      const variants=[1,2,3].map(threads=>{
        const name='cpu-'+threads+'.mp4';
        draw(softwareAvcArguments(level,threads),name);
        return info(name);
      });
      const mac=info('mac.mp4');
      for(const part of [mac,...variants]){
        assert.equal(part.frames,132);
        assert.equal(part.bFrames,0);
        assert.equal(part.startTime,0);
        assert.equal(part.duration,2.2);
        assert.ok(part.encodingSignature);
      }
      assert.equal(new Set(variants.map(v=>v.encodingSignature)).size,1);
      if(mac.encodingSignature!==variants[0].encodingSignature){
        t.skip('system VideoToolbox has a different AVC configuration; this Mac uses hardware alone');
        return;
      }
      await fs.writeFile(path.join(cwd,'list.txt'),['mac','cpu-1','cpu-2','cpu-3','mac'].map(s=>"file '"+s+".mp4'\nduration 2.2\n").join(''));
      run(ffmpeg,'-xerror','-f','concat','-safe','1','-auto_convert','0','-i','list.txt',
        '-map','0:v:0','-c:v','copy','-movie_timescale','60000','final.mp4');
      const a=frames('mac.mp4'),expected=[...a,...[1,2,3].flatMap(i=>frames('cpu-'+i+'.mp4')),...a];
      assert.equal(expected.length,660);
      assert.equal(info('final.mp4').encodingSignature,mac.encodingSignature);
      assert.deepEqual(frames('final.mp4'),expected);
      for(const time of [2.1,2.2,4.3,4.4,6.5,6.6,8.7,8.8]){
        const frame=Math.round(time*60);
        assert.deepEqual(frames('final.mp4',time,10),expected.slice(frame,frame+10));
      }
    });
}
