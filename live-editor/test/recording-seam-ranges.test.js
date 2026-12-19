import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {exportSegments,availableSegments} from '../server/export-plan.js';
import {presentationClock} from '../server/media.js';
import {renderBlocks,RenderPipeline,presentationSegments,seamFramePhase} from '../server/render-plan.js';
import {readSeamOverlay} from '../server/overlay-seams.js';
import {previewSeamPosition} from '../shared/recording-seams.js';

const old={id:'b',start:10,duration:10,seamToNext:{next:'a',videoCut:19.5,audioCut:19.504,nextVideoStart:20,nextAudioStart:20.004}};
const right={id:'a',start:20,duration:10};
const sources=[{id:'first',start:0,duration:7},old,right];
const pieces=s=>s.map(({source,from,to})=>[source.id,from,to]);
const plan=(start,end,scope='clips')=>exportSegments(sources,[{start,end}],scope);

test('a verified seam keeps original selection timestamps, projects old-only cuts and plays duplicate packets once',()=>{
  assert.deepEqual(pieces(plan(19.625,19.875)),[['a',20.125,20.375]]);
  assert.deepEqual(pieces(plan(19,19.75)),[['b',19,19.5],['a',20,20.25]]);
  assert.deepEqual(pieces(plan(19,21)),[['b',19,19.5],['a',20,21]]);
  assert.equal(plan(19,21)[0].seamEnd,old.seamToNext);
  assert.equal(previewSeamPosition(sources,19.75),20.25);
  assert.equal(previewSeamPosition(sources,20.25),20.25);
  // When an old selection touches opposite edges of the replay it can contain
  // two disjoint pieces of the new segment. Never fill their unselected middle.
  assert.deepEqual(pieces(plan(19.875,20.125)),[['a',20,20.125],['a',20.375,20.5]]);
});
test('a known later overlap does not fill an earlier true outage',()=>{
  assert.throws(()=>plan(5,25),/断流空缺/);
  assert.deepEqual(pieces(plan(5,25,'full')),[['first',5,7],['b',10,19.5],['a',20,25]]);
  assert.deepEqual(pieces(availableSegments(sources,{start:7,end:10})),[]);
  assert.throws(()=>plan(6,9),/末尾尚未完整/);
});
test('a clip crosses late file openings only between adjacent selected sources with verified media continuity',()=>{
  const left={...old,seamToNext:{...old.seamToNext,nextVideoStart:22,nextAudioStart:22.004}};
  const middle={...right,start:22,seamToNext:{next:'c',videoCut:31.5,nextVideoStart:34}};
  const last={id:'c',start:34,duration:5};
  const select=(from,to,series=[left,middle,last])=>exportSegments(series,[{start:from,end:to}],'clips');
  assert.deepEqual(pieces(select(19,35)),[['b',19,19.5],['a',22,31.5],['c',34,35]]);
  assert.deepEqual(pieces(select(19.625,19.875)),[['a',22.125,22.375]]);
  assert.throws(()=>select(20.5,21.5),/末尾尚未完整/);
  assert.throws(()=>select(21,23),/断流空缺/);
  assert.throws(()=>select(19,21),/末尾尚未完整/);
  assert.throws(()=>select(19,35,[left,{...middle,seamToNext:undefined},last]),/断流空缺/);
});
test('old cache tail no longer matches and selected repeated-only footage prepares the right source',()=>{
  const all=renderBlocks(sources,60,30);
  assert.deepEqual(all.map(b=>[b.source.id,b.endMs]),[['first',7000],['b',19500],['a',30000]]);
  assert.deepEqual(renderBlocks(sources,60,30,[{start:19.625,end:19.875}]).map(b=>b.source.id),['a']);
});
test('old and new XML events each follow their corresponding packets once; unmodified saved rows stay on their original clocks',()=>{
  const rows=[{id:'one',source:'b',time:19.75},{id:'two',source:'a',time:20.25},{id:'three',source:'a',time:20.4}];
  const read=(from,to)=>rows.filter(row=>from<=row.time&&row.time<=to);
  assert.deepEqual(readSeamOverlay(sources,20.2,20.3,read).map(r=>[r.id,r.time]),[['one',20.25],['two',20.25]]);
  assert.deepEqual(readSeamOverlay(sources,19.5,19.9,read),[]);
  assert.equal(rows[0].time,19.75);
});

test('a seek on an already-open successor uses its own clock even when the old file ends later',()=>{
  const overlapping=[{...old,seamToNext:{...old.seamToNext,nextVideoStart:19.75,nextAudioStart:19.754}}, {...right,start:19.75}];
  assert.equal(previewSeamPosition(overlapping,19.8),19.8);
  assert.deepEqual(pieces(exportSegments(overlapping,[{start:19.8,end:19.9}],'clips')),[['a',19.8,19.9]]);
});

test('a pre-upgrade cache at the new opening is invalidated even when its block times match',async()=>{
  const plainSources=[sources[0],{...old,seamToNext:undefined},right],renderer=new RenderPipeline({store:{}},()=> '');
  renderer.sourceFingerprint=async()=> 'original-content';
  const spec=(items,block)=>renderer.spec({id:'session',sources:items,profile:{fps:30},layout:[],snapshot:{},linkmicEvents:[]},block);
  const first=renderBlocks(sources)[0],opening=renderBlocks(sources).at(-1);
  assert.deepEqual(await spec(sources,first),await spec(plainSources,first));
  assert.notDeepEqual(await spec(sources,opening),await spec(plainSources,opening));
});


test('presentation holds B-frame pictures before the common IDR and reuses the old CFR sampling phase',()=>{
  const prior={id:'old',start:321.883,duration:135.559,seamToNext:{next:'new',videoCut:456.883,nextVideoStart:457.442,compositionMs:66}};
  const next={id:'new',start:457.442,duration:60},all=[prior,next];
  const segments=exportSegments(all,[{start:453,end:462}],'clips'),display=presentationSegments(segments);
  assert.deepEqual(display.map(s=>[s.from,+s.to.toFixed(3)]),[[453,456.949],[457.508,462]]);
  assert.equal(segments[0].to,456.883,'keep DTS cut for packet copy and audio');
  const phase=seamFramePhase(all,next,60);
  assert.ok(Math.abs(phase+.009)<.000001);
  // Each displayed picture in a verified shared GOP must round to the same
  // offset from its IDR. Include both sides of the source 33/34 ms cadence.
  for(const dt of [0,.032,.033,.034,.066,.1,.133,.167,.233,.299]){
    const oldPts=456.949,newPts=457.508+phase;
    assert.equal(Math.round((newPts+dt)*60)-Math.round(newPts*60),Math.round((oldPts+dt)*60)-Math.round(oldPts*60));
  }
  assert.equal(seamFramePhase([prior,{id:'unrelated',start:600}],{id:'unrelated'},60),0);
  const inside=presentationSegments(exportSegments(all,[{start:457.02,end:457.38}],'clips'));
  assert.equal(inside.length,1);
  assert.equal(inside[0].source.id,next.id);
});

test('joined danmaku keeps the sub-frame keyframe offset at the ASS input while clean video starts at zero',()=>{
  const base=right.start+.001,start=right.start+1/30,end=start+.1;
  const frames=filter=>execFileSync(process.env.FFPROBE_PATH||'ffprobe',[
    '-v','error','-f','lavfi','-i',`color=s=16x16:r=30:d=0.25,${filter}`,
    '-show_entries','frame=pts_time','-of','csv=p=0'
  ],{encoding:'utf8',windowsHide:true}).trim().split(/\r?\n/).map(Number);
  // ASS events are relative to the preceding keyframe. Subtracting base
  // on a 1/60 time base loses almost a frame when it is 1 ms off-grid.
  const overlay=frames(presentationClock(sources,right,start,end,base,60,{danmaku:true}));
  assert.equal(overlay.length,6);
  for(const [i,pts] of overlay.entries()){
    assert.ok(Math.abs(base+pts-(start+i/60))<.000002,`ASS frame ${i} at ${pts}s`);
  }
  const clean=frames(presentationClock(sources,right,start,end,base,30)+',setpts=PTS-STARTPTS');
  assert.equal(clean.length,3);
  for(const [i,pts] of clean.entries())assert.ok(Math.abs(pts-i/30)<.000002,`clean frame ${i} at ${pts}s`);
});
