import { AsyncLocalStorage } from 'node:async_hooks';
import { detectExportEncoder, softwareEncoder } from './export-encoding.js';

export async function liveEncoderMode(media, {allowSoftware=true}={}){
  if(media.closed||(!allowSoftware&&media.exportAcceleration==='software'))return null;
  // Use the same bounded low-priority lane and the export encoder actually
  // selected on this device. A failed GPU probe alone never grants CPU work.
  const operation={started:performance.now(),stages:{},live:true};
  try {
    return await media.preparationContext.run(operation,async()=>{
      const shutdown=media.preparationShutdown.signal;
      const encoder=await media.renderer.encoder({background:true,signal:shutdown});
      if(media.closed)return null;
      if(encoder.hardware===true&&['h264_videotoolbox','h264_nvenc','h264_qsv','h264_amf'].includes(encoder.id))return 'hardware';
      if(!allowSoftware||encoder.hardware!==false||encoder.id!=='libx264'||media.idlePolicy.threads>2)return null;
      const signal=AbortSignal.any([shutdown,AbortSignal.timeout(3000)]);
      await media.process(['-readrate','1','-f','lavfi','-i','color=c=black:size=160x90:rate=30',
        '-frames:v','2','-an','-c:v','libx264','-threads','1','-f','null','-'],{background:true,signal});
      return signal.aborted||media.closed?null:'software';
    });
  }catch{return null;}
}

export function startEncoderProbe(media, priority,background,ownerSignal) {
  const controller=new AbortController();
  const signal=ownerSignal?AbortSignal.any([ownerSignal,controller.signal]):controller.signal;
  const probe=media.encoderProbe={priority,controller,started:false};
  // Start the per-device timeout only after admission. A queue drain may run
  // in another export's async context, so keep the probe owner's cancellation.
  const run=AsyncLocalStorage.bind(()=>{
    probe.started=true;
    return detectExportEncoder((args,options)=>media.processInternal(args,{...options,background}),{signal,allowSingle:process.platform==='win32'||process.platform==='darwin'});
  });
  probe.done=media.scheduled(background?'background':'foreground',signal,run,'media').then(encoder=>{
    if(!signal.aborted&&!media.closed&&media.encoderProbe===probe)media.exportEncoder??=Promise.resolve(encoder);
  }).catch(error=>{
    if(!signal.aborted)throw error;
  }).finally(()=>{
    if(media.encoderProbe===probe)media.encoderProbe=null;
  });
  return probe.done;
}

export async function selectExportEncoder(media, {background=false,signal}={}) {
  signal=media.exportSignal(signal);
  const lane=media.schedulingLane(background?'background':'foreground');
  const priority=['background','live-background','automatic','foreground'].indexOf(lane);
  for(;;){
    media.assertExportActive();
    signal?.throwIfAborted();
    if(media.closed)throw new Error('视频服务已关闭。');
    if(media.exportAcceleration==='software')media.exportEncoder??=Promise.resolve(softwareEncoder());
    if(media.exportEncoder)return media.exportEncoder;
    const probe=media.encoderProbe;
    if(!probe||(!probe.started&&priority>probe.priority)){
      // A recording can hold the ordinary background lane indefinitely.
      // Move queued detection to the caller's lane, but share a running probe.
      probe?.controller.abort();
      await media.startEncoderProbe(priority,background,signal);
    }else if(signal){
      // A waiter may leave without stopping somebody else's FFmpeg process.
      const cancelled=Promise.withResolvers();
      signal.addEventListener('abort',cancelled.resolve,{once:true});
      try{await Promise.race([probe.done,cancelled.promise]);}
      finally{signal.removeEventListener('abort',cancelled.resolve);}
    }else await probe.done;
    // If the owner was interrupted, the next live caller retries the probe.
  }
}
