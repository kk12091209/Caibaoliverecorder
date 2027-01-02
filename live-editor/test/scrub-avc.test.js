import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createApp, fetch} from './helpers/authenticated-app.js';
import {avcPackets, createScrubDecoder} from '../src/scrub-decoder.js';
import {chunkReaderCount} from '../server/storage-files.js';
import {scrubAvcSample} from '../server/scrub-avc.js';

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg';
const ffprobe=process.env.FFPROBE_PATH||'ffprobe';

test('AVC scrubbing returns only the bounded video GOP, not audio or metadata, and can fall back to JPEG',async t=>{
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-avc-'));
  const app=await createApp({data:path.join(root,'data'),noRecorder:true,updatesAutoCheck:false,port:0,compact:false,preparation:false,ffmpeg,ffprobe});
  t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});});
  await app.startupRecovery;
  const file=path.join(root,'demo.flv');
  execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=25:duration=6',
    '-f','lavfi','-i','anullsrc=r=44100:cl=stereo:d=6','-c:v','libx264','-preset','ultrafast',
    '-g','125','-bf','2','-c:a','aac',file],{windowsHide:true});
  const session=app.store.createSession({status:'finished'});
  const source=app.store.addSource(session.id,file,0,session.created,true);
  for(let i=0;i<10;i++)await app.ingestor.tick();
  const frame=at=>fetch(app.runtime.origin+'/api/sessions/'+session.id+'/preview?frame=1&codec=avc&start='+at);
  const result=await frame(1.45);
  assert.equal(result.status,200);
  assert.equal(result.headers.get('content-type'),'application/octet-stream');
  const sample=new Uint8Array(await result.arrayBuffer());
  const [config,...pictures]=avcPackets(sample);
  assert.match(config.codec,/^avc1\.[a-f0-9]{6}$/);
  assert.equal(pictures[0].type,'key');
  assert.ok(pictures.length>25&&pictures.length<55);
  const start=Number(result.headers.get('X-Caibo-AVC-Target'));
  const base=Number(result.headers.get('X-Caibo-AVC-Base'));
  assert.equal(start,1.45);
  const nearest=Math.min(...pictures.map(p=>base+p.timestamp/1e6).filter(x=>x>=start-.0001));
  assert.ok(nearest>=start-.0001&&nearest<start+.05);
  assert.ok(pictures.some((p,i)=>i&&p.timestamp<pictures[i-1].timestamp),'B frame reordering');
  assert.throws(()=>[...avcPackets(sample.subarray(0,sample.length-1))],/Incomplete/);
  assert.equal(chunkReaderCount(app.store,source.id),0);
  assert.equal((await frame(4)).headers.get('content-type'),'image/jpeg','long GOP uses the precise fallback');
  assert.equal((await frame(12)).status,204);
  // The strip uses the indexed keyframe, without running the more expensive
  // precise scrub fallback, creating a foreground hold or saving a sidecar.
  const endpoint=app.runtime.origin+'/api/sessions/'+session.id+'/filmstrip?at=';
  assert.notEqual((await globalThis.fetch(endpoint+1)).status,200);
  for(const invalid of ['','-1','NaN','Infinity'])assert.equal((await fetch(endpoint+invalid)).status,400);
  const before=await fs.readFile(file);
  const thumb=await fetch(endpoint+4);
  assert.equal(thumb.status,200);assert.equal(thumb.headers.get('cache-control'),'no-store');
  assert.equal(Number(thumb.headers.get('X-Caibo-AVC-Base')),base);
  const data=new Uint8Array(await thumb.arrayBuffer());
  assert.ok(data.length<=640*1024);assert.deepEqual([...avcPackets(data)],[config,pictures[0]]);
  assert.deepEqual(await fs.readFile(file),before);
  assert.equal(chunkReaderCount(app.store,source.id),0);
  assert.equal(app.media.probes.size,0);
  const {isRecording,preparation,hasForegroundWork}=app.media;
  try{
    app.media.stripAfter=0;
    assert.equal((await fetch(endpoint+12)).status,204);
    app.media.stripAfter=0;
    app.media.isRecording=()=>true;app.media.preparation={canReadFrame:()=>false};
    assert.equal((await fetch(endpoint+1)).status,204);
    app.media.isRecording=()=>false;app.media.hasForegroundWork=()=>true;
    assert.equal((await fetch(endpoint+1)).status,204);
    assert.equal(app.media.stripAfter,0);
  }finally{
    Object.assign(app.media,{isRecording,preparation,hasForegroundWork});
  }
  assert.equal(chunkReaderCount(app.store,source.id),0);
  assert.equal(await scrubAvcSample(app.media,{...source,seamToNext:{}},1,new AbortController().signal,'normal'),null);
  assert.equal(chunkReaderCount(app.store,source.id),0);
});

test('decoder picks the nearest picture by presentation time and releases every frame and decoder on cancellation',async t=>{
  const oldDecoder=globalThis.VideoDecoder, oldChunk=globalThis.EncodedVideoChunk;
  t.after(()=>{for(const [key,old] of Object.entries({VideoDecoder:oldDecoder,EncodedVideoChunk:oldChunk})){
    if(old===undefined)delete globalThis[key];else globalThis[key]=old;
  }});
  const frames=[];
  let instances=0,closed=0,stall=false;
  globalThis.EncodedVideoChunk=class {constructor(init){Object.assign(this,init);}};
  globalThis.VideoDecoder=class {
    constructor({output}){this.output=output;instances++;}
    configure(){this.state='configured';}
    decode({timestamp}){
      const picture={timestamp,released:false,close(){assert.ok(!this.released);this.released=true;}};
      frames.push(picture);this.output(picture);
    }
    flush(){if(stall)return new Promise((_,reject)=>{this.reject=reject;});return Promise.resolve();}
    close(){closed++;this.state='closed';this.reject?.(new Error('cancelled'));}
  };
  function tag(type,dts,cts=0){
    const b=Buffer.alloc(27);
    b[0]=9;b.writeUIntBE(12,1,3);b.writeUIntBE(dts,4,3);b[11]=0x17;b[12]=type;
    b.writeIntBE(cts,13,3);b[16]=1;b.writeUInt32BE(23,23);
    return b;
  }
  const data=Buffer.concat([tag(0,0),tag(1,0),tag(1,40,120),tag(1,80,-40),tag(1,120,-40)]);
  const decoder=createScrubDecoder(),controller=new AbortController();
  const first=await decoder.decode(data,7,7.06,controller.signal);
  assert.equal(first.time,7.08);
  first.frame.close();
  stall=true;
  const next=decoder.decode(data,7,7.03,controller.signal);
  controller.abort();await assert.rejects(next);
  decoder.close();
  assert.equal(instances,1);assert.equal(closed,1);
  assert.ok(frames.every(f=>f.released));
});
