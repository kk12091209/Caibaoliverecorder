import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import {Store} from '../server/store.js';
import {DouyinRecorder} from '../server/douyin-recorder.js';
import {XiaohongshuPlatform} from '../server/xiaohongshu-platform.js';
import {setImmediate as settle} from 'node:timers/promises';
import {RecordingReader} from '../server/recording-read-ahead.js';
import {LiveRecordingHealth} from '../server/live-recording-health.js';
import {openRecordingInput} from '../server/recording-input.js';
import {FLV_HEADER} from '../server/flv-clock.js';
import {flvTag} from './helpers/source-stream-fixture.js';

function fixture(next){
  let pulls=0;
  const stream=new ReadableStream({
    pull(controller){
      const part=next(pulls++);
      if(part)controller.enqueue(part);
      else controller.close();
    }
  },{highWaterMark:0});
  const reader=new RecordingReader(stream.getReader());
  const progress={inFlightWriteSince:100,bytes:10,mediaMs:20};
  return {reader,progress,fill:(at=400)=>reader.bufferSlowWrite(progress,at),get pulls(){return pulls;},
    async close(){await reader.cancel();reader.releaseLock();}};
}

test('slow writes read ahead only after the watchdog threshold and deliver their entire prefix before a network failure',async t=>{
  const view=Buffer.alloc(128*1024);
  const failure=new Error('source failed');
  const f=fixture(n=>{
    if(n===4)throw failure;
    view[0]=n;
    return view.subarray(0,1);
  });
  t.after(()=>f.reader.releaseLock());
  f.fill(349);await settle();assert.equal(f.pulls,0);
  f.fill();f.fill();await settle();
  assert.equal(f.pulls,5);
  assert.deepEqual(f.progress,{inFlightWriteSince:100,bytes:10,mediaMs:20,queuedInputBytes:4,peakQueuedInputBytes:4});
  const held=performance.now();
  for(let i=0;i<4;i++){
    const r=await f.reader.read();
    assert.ok(r.at<=held);
    assert.deepEqual([...r.value],[i]);
    assert.equal(r.value.buffer.byteLength,1);
    assert.equal(f.progress.queuedInputBytes,3-i);
  }
  await assert.rejects(f.reader.read(),error=>error===failure);
  await assert.rejects(f.reader.cancel(),error=>error===failure);
});

test('one outstanding read can transfer to the consumer, or be cancelled while a write fails',async()=>{
  for(const cancel of [false,true]){
    let ref,pulls=0;
    const stream=new ReadableStream({start(controller){ref=controller;},pull(){pulls++;}},{highWaterMark:0});
    const r=new RecordingReader(stream.getReader()),p={inFlightWriteSince:0};
    r.bufferSlowWrite(p,300);r.bufferSlowWrite(p,301);
    await settle();assert.equal(pulls,1);
    if(cancel){
      await r.cancel();
    }else{
      const data=r.read();
      ref.enqueue(Uint8Array.of(51));ref.close();
      assert.equal((await data).value[0],51);
      assert.equal((await r.read()).done,true);
    }
    assert.equal(p.queuedInputBytes,0);
    r.releaseLock();assert.equal(stream.locked,false);
  }
});

test('the byte and item limits apply backpressure without truncating the next input',async t=>{
  for(const [size,n] of [[1,512],[1024*1024,8],[3*1024*1024,2]]){
    const f=fixture(i=>i<=n?Buffer.alloc(size,i%256):null);
    t.after(()=>f.close());
    f.fill();await settle();
    const expected=n+Number(size===3*1024*1024);
    assert.equal(f.pulls,expected);
    assert.equal(f.progress.queuedInputBytes,size*n);
    f.fill();await settle();assert.equal(f.pulls,expected);
    for(let i=0;i<=n;i++){
      const data=await f.reader.read();
      assert.equal(data.value.byteLength,size);
      assert.equal(data.value[0],i%256);
    }
    assert.equal((await f.reader.read()).done,true);
    assert.equal(f.progress.queuedInputBytes,0);
  }
});

test('only four delayed streams hold queues per process, cancellation frees a slot exactly once',async t=>{
  const all=Array.from({length:6},()=>fixture(i=>i?null:Uint8Array.of(7)));
  t.after(()=>Promise.all(all.slice(1).map(f=>f.close())));
  all.forEach(f=>f.fill());await settle();
  assert.deepEqual(all.map(f=>f.pulls),[2,2,2,2,0,0]);
  await all[0].close();
  all[4].fill();all[5].fill();await settle();
  assert.deepEqual(all.map(f=>f.pulls),[2,2,2,2,2,0]);
  assert.equal((await all[5].reader.read()).value[0],7);
});

test('FLV buffering does not move the shared normalizer or acknowledge unwritten footage',async t=>{
  const header=Buffer.concat([FLV_HEADER,flvTag(9,0,24,{header:true}),flvTag(9,0,24,{key:true})]);
  const data=[header,flvTag(9,1000,24),flvTag(9,2000,24)];
  const body=new ReadableStream({pull(c){if(data.length)c.enqueue(data.shift());else c.close();}},{highWaterMark:0});
  const recorder={request:async()=>new Response(body),streamUrl:u=>u};
  const input=await openRecordingInput({streams:[{protocol:'flv',url:'https://cdn.example/v'}]},recorder,new AbortController().signal);
  t.after(()=>input.close());
  const p={observedAt:1200,bytes:1000,mediaMs:1100,inFlightWriteSince:1200,writeLatencyMs:1};
  input.bufferSlowWrite(p,1600);await settle();
  assert.equal(input.normalizer.duration,0);
  assert.equal(p.queuedInputBytes,78);
  const ingest={observedAt:1500,unreadBytes:0,lastProgressAt:1500,writeLatencyMs:2,inFlightWriteSince:null};
  const health=new LiveRecordingHealth({ingestor:{healthSnapshot:()=>ingest}});
  const room={roomId:1,platform:'douyin',recordingProgress:p};
  const status=()=>health.writer({status:'recording'},room,1800,[{id:'s',closed:0,duration:1,pos:900}]);
  status();Object.assign(p,{observedAt:1600,bytes:1500,mediaMs:1600});
  assert.equal(status().recordingWriteHealthy,false);
  p.inFlightWriteSince=null;
  assert.equal(status().recordingState,'observing');
  assert.equal(status().ioSettledAt,undefined);
  const bytes=[];
  for await(const frames of input.frames)bytes.push(...frames);
  assert.equal(p.queuedInputBytes,0);
  assert.equal(status().recordingState,'healthy');
  assert.equal(input.normalizer.duration,2);
  assert.equal(Buffer.concat(bytes).length,header.length+78);
});

for(const platform of ['douyin','xiaohongshu'])test(platform+' watchdog drains a slow write in order, without advancing persisted clocks or reconnecting',async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'flv-queue-')));
  const store=new Store(root);
  const start=Buffer.concat([FLV_HEADER,flvTag(9,0,24,{header:true}),flvTag(9,0,24,{key:true})]);
  const parts=[start,flvTag(9,1000,24,{key:true}),flvTag(9,2000,24,{key:true})];
  let pulls=0,opens=0,held=false,observation;
  const received=Promise.withResolvers();
  const body=new ReadableStream({pull(c){
    if(pulls<parts.length)c.enqueue(parts[pulls++]);
    else{c.close();received.resolve();}
  }},{highWaterMark:0});
  const roomInfo={webRid:'123',roomId:'456',name:'隔离样本',streaming:true,stream:{url:'https://unit.invalid/video.flv'}};
  const options={watchdogMs:20,chat:{start(){},async stop(){},async close(){}},streamUrl:u=>u,
    resolver:{async room(){return roomInfo;}},request:async()=>{opens++;return new Response(body);}};
  const recorder=platform==='douyin'?new DouyinRecorder(store,options):
    new XiaohongshuPlatform(store,{xiaohongshu:{...options,session:{}}}).core;
  t.after(async()=>{await recorder.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  const open=fs.open.bind(fs);
  t.mock.method(fs,'open',async(file,flags,...other)=>{
    const handle=await open(file,flags,...other);
    if(flags==='wx'&&String(file).endsWith('.flv')){
      const write=handle.write.bind(handle);
      handle.write=async(...args)=>{
        if(!held){
          held=true;
          let timer;
          try{
            await Promise.race([received.promise,new Promise((_,reject)=>{
              timer=setTimeout(()=>reject(Error('input was not drained while writing')),5000);
            })]);
            observation={...recorder.room('123').progress};
          }finally{clearTimeout(timer);}
        }
        return write(...args);
      };
    }
    return handle;
  });
  recorder.start();
  await recorder.add({webRid:'123'});
  const room=recorder.room('123');await room.active;
  assert.equal(opens,1);
  assert.equal(observation?.queuedInputBytes,parts[1].length+parts[2].length);
  assert.equal(observation.bytes,0);
  assert.equal(observation.mediaMs,0);
  const [source]=store.sources(room.session);
  assert.equal(source.error,'');
  assert.deepEqual(await fs.readFile(source.path),Buffer.concat(parts));
  assert.equal(body.locked,false);
});
