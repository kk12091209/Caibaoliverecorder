import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {Store} from '../server/store.js';
import {Media} from '../server/media.js';
import {Ingestor,FLV_HEADER,tags,timestamp,retime} from '../server/ingest.js';

test('precise clips keep the displayed picture before an IDR and the same picture at a verified new opening',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'precise-bframe-'));
  const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
  const run=(args,input)=>execFileSync(ffmpeg,['-v','error','-nostdin',...args],{input,maxBuffer:4*1024*1024});
  const store=new Store(path.join(root,'data'));store.projectRoot=root;
  const media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});media.work=async()=>{};
  t.after(async()=>{await media.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  const file=path.join(root,'numbered.flv'),width=128,height=32,count=110;
  const pixels=Buffer.alloc(width*height*count);
  for(let i=0;i<count;i++)for(let y=0;y<height;y++)for(let bit=0;bit<8;bit++){
    const start=(i*height+y)*width+bit*16;
    pixels.fill(i&(1<<bit)?220:24,start,start+16);
  }
  run(['-f','rawvideo','-pix_fmt','gray','-s','128x32','-r','30','-i','pipe:0','-f','lavfi','-i','aevalsrc=0.25*sin(2*PI*(300*t+80*t*t)):s=48000',
    '-shortest','-c:v','libx264','-pix_fmt','yuv420p','-x264-params','keyint=30:min-keyint=30:scenecut=0:bframes=2:b-adapt=0','-c:a','aac',file],pixels);
  const all=tags((await fs.readFile(file)).subarray(13)).items.map(x=>x.tag);
  const data=all.filter(tag=>(tag[0]===8||tag[0]===9)&&tag[12]===1);
  const headers=all.filter(tag=>(tag[0]===8||tag[0]===9)&&tag[12]===0);
  const idr=data.filter(tag=>tag[0]===9&&tag[11]>>4===1)[2],cut=timestamp(idr),start=cut/1000,end=start+.3;
  assert.ok(idr.readIntBE(13,3)>0);
  const frames=(input,filter)=>{
    const bytes=run(['-copyts','-i',input,'-map','0:v','-an',...(filter?['-vf',filter]:[]),'-fps_mode','passthrough','-pix_fmt','gray','-f','rawvideo','pipe:1']);
    const ids=[];
    for(let pos=0;pos<bytes.length;pos+=width*height){
      let id=0;for(let bit=0;bit<8;bit++)if(bytes[pos+width*8+bit*16+8]>128)id+=1<<bit;
      ids.push(id);
    }
    return ids;
  };
  const expected=frames(file,`trim=start=${start}:end=${end}`);
  assert.ok(expected.length>=8);assert.equal(new Set(expected).size,expected.length);
  const split=cut+560,parts=[['A',0,data.filter(tag=>timestamp(tag)<split)],
    ['B',split/1000,data.filter(tag=>timestamp(tag)>=cut).map(tag=>retime(tag,timestamp(tag)-cut))]];
  const ingestor=new Ingestor(store);
  for(const joined of [false,true]){
    const session=store.createSession({room:1,status:'finished'});
    for(const [label,at,packets] of (joined?parts:parts.slice(0,1))){
      const f=path.join(root,session.id+label+'.flv');
      await fs.writeFile(f,Buffer.concat([FLV_HEADER,...headers,...packets]));
      store.addSource(session.id,f,at,session.created,true);
    }
    for(let i=0;i<6;i++)await ingestor.tick();
    await store.indexRecordingSeams(session.id);
    if(joined)assert.ok(store.sources(session.id)[0].seamToNext);
    for(const at of joined?[start,split/1000]:[start]){
      const job=await media.enqueue(session.id,{scope:'clips',mode:'clean',ranges:[{start:at,end:at+.3}],exportDirectory:path.join(root,'exports')});
      const out=await media.exportJob(job);
      assert.deepEqual(frames(out),expected);
    }
  }
});
