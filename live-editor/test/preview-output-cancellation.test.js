import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {Media} from '../server/media.js';

function pausedPlayer(){
  const child=new EventEmitter();
  child.stdin=new PassThrough();child.stdin.resume();child.stdout=new PassThrough();child.stderr=new PassThrough();
  child.stdio=[child.stdin,child.stdout,child.stderr,new PassThrough()];child.pid=Number.NaN;
  let closed=false;child.kill=()=>{if(!closed){closed=true;setTimeout(()=>{child.stdout.end();child.emit('close',1);},5);}return true;};
  const media=Object.assign(Object.create(Media.prototype),{closed:false,ffmpeg:'fake',children:new Set(),backgroundChildren:new Set(),interactiveChildren:new Set(),spawnTracked:()=>child});
  let received;const writing=new Promise(resolve=>{received=resolve;});
  const output=new Writable({highWaterMark:1,write(_bytes,_encoding,_callback){received();/* paused browser: never drains */}});
  return {child,media,output,writing};
}

test('cancelled preview releases a backpressured output instead of blocking the next source',async()=>{
  const {child,media,output,writing}=pausedPlayer(),controller=new AbortController();
  const operation=media.processInternal([],{output,signal:controller.signal,interactive:true});
  child.stdout.write(Buffer.alloc(128*1024));await writing;controller.abort();
  const result=await Promise.race([operation.then(()=>'settled'),delay(100).then(()=>'stuck')]);
  // Release the intentionally blocked sink even when verifying the old defect.
  output.destroy();await operation;
  assert.equal(result,'settled');assert.equal(output.destroyed,true);assert.equal(media.children.size,0);assert.equal(media.interactiveChildren.size,0);
});

test('idle preview cancels its blocked response and waiting live input without a browser disconnect',async()=>{
  const {child,media,output,writing}=pausedPlayer(),controller=new AbortController();
  const waiting=Promise.withResolvers(),unblock=Promise.withResolvers();
  let inputReleased=false;
  async function* liveInput(signal){
    try{
      yield Buffer.from('FLV');
      signal.addEventListener('abort',unblock.resolve,{once:true});
      waiting.resolve();
      await unblock.promise;
    }finally{inputReleased=true;}
  }
  const operation=media.processInternal([],{input:liveInput,output,signal:controller.signal,interactive:true,idleMs:40});
  const failure=operation.then(()=>null,error=>error.code);
  try{
    child.stdout.write(Buffer.alloc(128*1024));await Promise.all([waiting.promise,writing]);
    assert.equal(await Promise.race([failure,delay(1000).then(()=>'unsettled')]),'MEDIA_STALLED');
    assert.equal(controller.signal.aborted,false);
    assert.equal(inputReleased,true);assert.equal(output.destroyed,true);
    assert.equal(media.children.size,0);assert.equal(media.interactiveChildren.size,0);
  }finally{unblock.resolve();controller.abort();output.destroy();await failure;}
});
