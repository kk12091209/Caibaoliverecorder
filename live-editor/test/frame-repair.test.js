import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import {renderVideo} from '../server/render-video.js';

test('a short-block repair is bounded, cancellable and verifies the entire packet clock and independent cut',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'frame-repair-'));
  t.after(async()=>fs.rm(root,{recursive:true,force:true}));
  for(const mode of ['ok','active','background','live','open','clip','claimed','clock','header','no-key','duration','again','new-recording','aborted']){
    const initial=Object.assign(Error('three missing samples'),{shortHardwareFrames:3,shortFrameSignature:'expected'});
    const op={route:'prepared-v9',frameRepairAttempt:mode==='claimed'};
    const result={frames:240,codec:'h264',audioStreams:0,videoStreams:1,encodingSignature:'expected',
      fps:60,bFrames:0,duration:mode==='duration'?4.1:4,startTime:0};
    const parts=[],final=path.join(root,'out.mp4');
    const controller=new AbortController();
    const pipeline={media:{
      exportContext:{getStore:()=>op},temporaryDirectory:async()=>root,
      temporaryWorkspaces:{finish:async()=>{}},process:async()=>{},probe:async()=>result,
      probePackets:async()=>Array.from({length:240},(_,i)=>({pts_time:(mode==='clock'&&i===60?59:i)/60,
        dts_time:i/60,flags:i===0||i===120&&mode!=='no-key'?'K__':'___'})),
      isRecording:()=>mode==='active'||mode==='new-recording'&&parts.length>0},
      encodedInfo:new Map(),renderSequence:async()=>{if(mode==='aborted')controller.abort();throw initial;},
      renderVideo:async(_plan,_source,from,to)=>{
        parts.push([from,to]);if(mode==='again')throw initial;
        return {encodingSignature:mode==='header'?'changed':'expected'};
      }};
    const plan={id:'sample',profile:{fps:60},fullExport:mode!=='clip',live:mode==='live'};
    const run=()=>renderVideo(pipeline,plan,{closed:mode==='open'?0:2},60,64,final,
      {background:mode==='background',signal:controller.signal});
    if(mode==='ok'){
      assert.equal(await run(),result);assert.equal(op.frameRepairSeconds,4);
      assert.deepEqual(parts,[[60,62],[62,64]]);
      await assert.rejects(run());assert.equal(parts.length,2);
      continue;
    }
    await assert.rejects(run());
    assert.equal(pipeline.encodedInfo.size,0);assert.equal(op.frameRepairSeconds,undefined);
    const expected=['again','new-recording'].includes(mode)?1:['clock','header','duration','no-key'].includes(mode)?2:0;
    assert.equal(parts.length,expected,mode);
  }
});
