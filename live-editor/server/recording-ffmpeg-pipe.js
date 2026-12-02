import {spawn} from 'node:child_process';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';

// FFmpeg only receives bytes from a validated source on stdin. Backpressure from
// the recording writer propagates through stdout, FFmpeg, stdin and the source.
export function recordingFfmpegPipe({ffmpeg,args,signal,lifetime=new AbortController(),input,portrait,
  startupDeadline,safeError,startError,processError}) {
  const combined=signal?AbortSignal.any([signal,lifetime.signal]):lifetime.signal;
  combined.throwIfAborted();
  const stdio=['pipe','pipe','ignore'];
  if(portrait)stdio.push('pipe');
  const child=spawn(ffmpeg,args,{windowsHide:true,stdio});
  if(portrait) {
    // A bounded, decoded local PNG. The child never receives its remote URL.
    child.stdio[3].on('error',()=>{});
    child.stdio[3].end(portrait);
  }
  let failure, exited=false;
  const exit=new Promise(resolve=>{
    child.once('error',()=>{failure??=startError;});
    child.once('close',code=>{
      exited=true;
      clearTimeout(startupDeadline);
      if(code!==0 && !combined.aborted)failure??=processError;
      lifetime.abort();
      resolve();
    });
  });
  function stop(){
    if(exited)return;
    // Closing our pipe ends also unblocks a consumer paused with buffered output.
    child.stdout.destroy();
    child.stdin.destroy();
    child.stdio[3]?.destroy();
    child.kill('SIGKILL');
  }
  combined.addEventListener('abort',stop,{once:true});
  async function* bytes(){
    try {yield* input(combined);}
    catch(cause){if(!combined.aborted)failure=safeError(cause);}
  }
  const feeding=pipeline(Readable.from(bytes(),{objectMode:false}),child.stdin,{signal:combined}).catch(()=>{});
  const closed=Promise.all([feeding,exit]).then(()=>{combined.removeEventListener('abort',stop);});
  const output=child.stdout[Symbol.asyncIterator]();
  const body=new ReadableStream({
    async pull(controller){
      try {
        const part=await output.next();
        if(!part.done){clearTimeout(startupDeadline);controller.enqueue(part.value);return;}
        await closed;
        signal?.throwIfAborted();
        if(lifetime.signal.aborted && lifetime.signal.reason?.name!=='AbortError')throw lifetime.signal.reason;
        if(failure)throw failure;
        controller.close();
      }catch(cause){lifetime.abort();controller.error(signal?.aborted?signal.reason:safeError(cause));}
    },
    async cancel(){lifetime.abort();await closed;},
  });
  return {ok:true,status:200,body,closed};
}
