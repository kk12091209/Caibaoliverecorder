import test from 'node:test';
import assert from 'node:assert/strict';
import {previewSourceAt,nextPreviewPosition,stepPreviewPosition} from '../shared/preview-position.js';

const first={id:'old',start:0,duration:6,seamToNext:{next:'new',videoCut:5,nextVideoStart:8}};
const next={id:'new',start:8,duration:5};
const sources=[first,next];

test('old saved preview locations resolve to the matching content and timeline after a confirmed seam',()=>{
  assert.deepEqual(previewSourceAt(sources,4.96),{time:4.96,source:first});
  assert.deepEqual(previewSourceAt(sources,5),{time:8,source:next});
  assert.deepEqual(previewSourceAt(sources,5.25),{time:8.25,source:next});
  assert.deepEqual(previewSourceAt(sources,7),{time:7,source:undefined});
  assert.deepEqual(previewSourceAt(sources,8.1),{time:8.1,source:next});
  assert.equal(nextPreviewPosition(sources,'old',3,4.99,25),8);
  assert.equal(stepPreviewPosition(sources,8,-.04),4.96);
  assert.equal(stepPreviewPosition(sources,9,-.04),8.96);
});

test('healthy/unknown sources retain earlier source priority; direct seeks into real gaps stay unresolved',()=>{
  const a={id:'a',start:0,duration:5},b={id:'b',start:4,duration:5},c={id:'c',start:12,duration:2};
  assert.equal(previewSourceAt([a,b,c],4.5).source,a);
  assert.equal(previewSourceAt([a,b,c],10).source,undefined);
  assert.equal(nextPreviewPosition([a,b,c],'b',5,9,25),12);
});

test('a 90-second preview ending three frames before a verified cut continues in the old file',()=>{
  const left={...first,duration:106,seamToNext:{...first.seamToNext,videoCut:105}};
  const right={...next,start:108};
  assert.equal(nextPreviewPosition([left,right],'old',14.9,104.9,30),104.9);
  assert.equal(nextPreviewPosition([left,right],'old',104.9,105,30),108);
});

test('a pending seam scan is registered and drained before its material can be deleted',async()=>{
  const {Media}=await import('../server/media.js');
  const scan=Promise.withResolvers();
  const media=Object.assign(Object.create(Media.prototype),{
    store:{session:()=>({room:7734200}),sources:()=>sources,indexRecordingSeams:()=>scan.promise},
    blockedSessions:new Map(),previews:new Map(),enqueues:new Set(),probes:new Set(),
    process:()=>assert.fail('cancelled preview started FFmpeg'),
  });
  const pending=media.preview('recording',1,{writeHead:()=>assert.fail('cancelled preview sent headers')});
  const rejection=assert.rejects(pending,error=>error.code==='PREVIEW_CANCELLED');
  assert.equal(media.previews.size,1);
  let drained=false;
  const cancelling=media.cancelPreviews('recording').then(()=>{drained=true;});
  await Promise.resolve();
  assert.equal(drained,false);
  scan.resolve();
  await Promise.all([rejection,cancelling]);
  assert.equal(media.previews.size,0);
});
