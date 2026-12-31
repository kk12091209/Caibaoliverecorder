import test from 'node:test';
import assert from 'node:assert/strict';
import {hasPairedSteps,projectBiliTime} from '../server/bili-media-clock.js';

const sample = (at, output = at, input = 5000 + output, reliable = true) =>
  Object.freeze({at, input, output, reliable});
const seal = duration => ({closed:true, duration});

test('an irregular last beat in cached footage needs a stable prior offset and cannot prove a gap',()=>{
  const points=[...Array.from({length:8},(_,i)=>sample(i+1,i+10)),sample(8.15,17.034)];
  const opts=seal(17.3),t=8.075;
  aligned(points,t,17.017,opts);
  const memo={};
  for (const t of [8.01,8.06,8.12,8.14])
    aligned(points,t,17+(t-8)*.034/.15,{...opts,memo});
  for (const invalid of [points.slice(-3),points.with(-2,sample(8,17,200)),
    points.with(-1,sample(8.15,17.034,5017.034,false))])
    assert.deepEqual(projectBiliTime(invalid,t,opts),{state:'uncertain',time:t});
  assert.deepEqual(projectBiliTime(points,t,{...opts,completeTail:false}),{state:'uncertain',time:t});
  assert.deepEqual(projectBiliTime(points,t,{...opts,outOfOrder:true}),{state:'uncertain',time:t});
  assert.deepEqual(projectBiliTime(points,t,seal(Infinity)),{state:'uncertain',time:t});
  assert.deepEqual(projectBiliTime(points,t,seal(17.01)),{state:'uncertain',time:t,unplaced:true});
});

test('a terminal frame slightly beyond playback cannot send the next receipt back to its wall time',()=>{
  const end=[sample(1,10.55),sample(2,11.55),sample(2.5,12.25),
    sample(3.8,13.55),sample(5.3,14.55),sample(5.33,14.85)];
  aligned(end,5.31,14.65,seal(14.83));
  const hidden=(points,t,duration)=>assert.deepEqual(projectBiliTime(points,t,seal(duration)),
    {state:'uncertain',time:t,unplaced:true});
  hidden(end,5.329,14.83);
  hidden(end,5.34,14.83);
  // The median arrival offset alone would still put this one inside
  // playback, but the last written frame has reached the end already.
  const tail=[sample(1,10.3),sample(2,11.4),sample(2.3,11.75),
    sample(3.15,12.85),sample(3.6,13.95),sample(4.15,14.25)];
  hidden(tail,4.155,14.21);
  assert.deepEqual(projectBiliTime(tail,4.155),{state:'pending',time:4.155});
  assert.deepEqual(projectBiliTime(tail,4.155,seal(15)),{state:'uncertain',time:4.155});
});
function aligned(points, elapsed, expected, options, tolerance = 1e-6) {
  const result = projectBiliTime(points, elapsed, options);
  assert.equal(result.state, 'aligned', `elapsed=${elapsed}`);
  assert.ok(Math.abs(result.time - expected) <= tolerance, `${result.time} vs ${expected}`);
}

test('initial GOP receipt can predate the file; arbitrary input origin and disk flush do not set the clock', () => {
  const samples = Object.freeze([sample(-1.2,0), sample(-0.2,1), sample(0.8,2), sample(1.8,3)]);
  aligned(samples, 0, 1.2);
  aligned(samples, 1.4, 2.6);
  // The next file has an independent origin, even if its input PTS starts at zero.
  aligned([sample(0,0,0), sample(1,1,1)], 0.25, 0.25);
});

// The CDN sent eight seconds of pictures before the first ordinary beat.
// The first two timestamps look reliable even though they were buffered.
function cachedOpening(first=1) {
  const cache=[sample(-.08,.13),sample(-.07,.66),sample(-.05,.63),sample(-.04,1.2)];
  for (let i=1;i<=7;i++) cache.push(sample(i*.008,1.2+i,5001.2+i,false));
  const live=Array.from({length:8},(_,i)=>{
    const at=first+i*.75;
    return [sample(at-.01,8+at-.27),sample(at+.01,8+at+.27)];
  });
  return [...cache,...live.flat()];
}

test('cached AVC pairs use the recovered clock for the first receipts, through every partial read',()=>{
  for (const delay of [.62,1,1.68]) {
    const points=cachedOpening(delay);
    const reads=points.map((_,i)=>({prefix:points.slice(0,i+1),memo:{}}));
    const options={...seal(18),memo:{}};
    let previous=0;
    for (const t of [...Array.from({length:221},(_,i)=>i/100),.413,.683].sort((a,b)=>a-b)) {
      const result=projectBiliTime(points,t,options);
      assert.equal(result.state,'aligned');
      assert.ok(result.time>=previous && Math.abs(result.time-8-t)<1e-6);
      previous=result.time;
      let visible;
      for (const {prefix,memo} of reads) {
        const part=projectBiliTime(prefix,t,{memo});
        if (part.state!=='pending') { visible=part;break; }
      }
      assert.deepEqual(visible,result);
    }
  }
});

test('an opening fit cannot assert a gap or borrow a cadence across an interrupted or rewritten source',()=>{
  const tape=cachedOpening();
  for (const points of [tape.slice(0,14),tape.with(7,{...tape[7],input:5030}),
    tape.with(11,{...tape[11],reliable:false}),tape.map((p,i)=>i>=11?{...p,input:p.output}:p)])
    assert.deepEqual(projectBiliTime(points,.413,seal(18)),{state:'uncertain',time:.413});
  assert.equal(projectBiliTime(tape,.413,{...seal(18),completeTail:false}).state,'uncertain');
  assert.equal(projectBiliTime(tape,.413,seal(7)).state,'uncertain');
  assert.equal(projectBiliTime(tape.slice(0,14),.413).state,'pending');
});

for (const seconds of [3, 10, 30, 60]) {
  test(`a ${seconds}s stall followed by complete catch-up preserves timing and message spacing`, () => {
    const points = [sample(0), sample(1), sample(2)];
    const end = 2 + seconds;
    for (let i = 1; i <= seconds; i++) {
      points.push(sample(end, 2 + i, 5002 + i, false));
    }
    assert.deepEqual(projectBiliTime(points, 2.5), {state:'pending', time:2.5});
    points.push(sample(end + 1), sample(end + 2));
    for (let t = 2.125; t < end + 1; t += 0.125) aligned(points,t,t);
  });

  test(`a ${seconds}s input jump removed from saved PTS separates pre-gap and post-gap markers`, () => {
    const end = 2 + seconds, step = 0.04;
    const points = [sample(0), sample(1), sample(2), sample(end, 2 + step, 5000 + end),
      sample(end + 1, 3 + step, 5001 + end), sample(end + 2, 4 + step, 5002 + end)];
    aligned(points, 1.8, 1.8);
    for (let t = 2.1; t < end - 0.1; t += 0.1) {
      assert.deepEqual(projectBiliTime(points, t), {state:'gap', time:t});
    }
    aligned(points, end, 2 + step);
    aligned(points, end + 0.5, 2.5 + step, seal(5));
    aligned(points, end + 1.75, 3.75 + step);
    assert.deepEqual(projectBiliTime(points, end + 2.5), {state:'pending', time:end + 2.5});
    aligned(points, end + 2.5, 4.5 + step, seal(5));
  });
}

test('synthetic tail matching the 152.2s file with 126.5s of media leaves the 146.418s comment off-screen', () => {
  // The log supplies elapsed and duration only. Last frame samples are synthetic.
  const points = [sample(140.5,125.46), sample(141.5,126.46), sample(141.54,126.5)];
  const comment = 146.418;
  assert.deepEqual(projectBiliTime(points, comment), {state:'pending', time:comment});
  assert.deepEqual(projectBiliTime(points, comment, seal(126.5)), {state:'gap', time:comment});
  aligned(points, 140.9, 125.86, seal(126.5));
});

test('late batch evidence needs a real output cut and the original edge receipts',()=>{
  const initial = [0,1,2,3,4,5,5.64].map(t=>sample(t));
  const a = sample(6.74,5.96);
  const b = sample(10,6,5010);
  const project=(first,second,t=8)=>projectBiliTime([...initial,first,second],t).state;
  const confirmed = {...b,priorDelay:.78};
  assert.equal(project(a,confirmed),'gap');
  for (const second of [b,{...b,priorDelay:-1},{...b,priorDelay:2.01},
    {...b,priorDelay:1.3},{...b,priorDelay:.78,reliable:false},{...confirmed,output:10}])
    assert.notEqual(project(a,second),'gap');
  assert.notEqual(project({...a,reliable:false},confirmed),'gap');
  for (const t of [6.72,6.75,9.98]) assert.notEqual(project(a,confirmed,t),'gap');
});

test('a second outage preserves the first correction and never stretches one across a reset', () => {
  const points = [sample(0), sample(1), sample(11,1.04,5011), sample(12,2.04,5012),
    sample(22,2.08,5022),sample(23,3.08,5023),sample(24,4.08,5024)];
  aligned(points,11.5,1.54,seal(4.1));
  assert.deepEqual(projectBiliTime(points, 14, seal(4.1)), {state:'gap', time:14});
  aligned(points,22.5,2.58,seal(4.1));
  points.push(sample(24.05,4.12,0));
  assert.deepEqual(projectBiliTime(points, 24.06, seal(4.2)), {state:'uncertain', time:24.06});
});

test('an early buffered source, clock reset or missing beat alone cannot certify lost pictures', () => {
  const clocks = [sample(-2,0,4,false), sample(-1,1,5,false), sample(1,3,7), sample(2,4,8)];
  assert.deepEqual(projectBiliTime(clocks, 0), {state:'uncertain', time:0});
  aligned(clocks, 1.5, 3.5);
  for (const input of [0, 5002, 95000]) {
    const samples = [sample(0), sample(1), sample(11,2,input), sample(12,3,input+1)];
    assert.deepEqual(projectBiliTime(samples, 6), {state:'uncertain', time:6});
    aligned(samples, 11.5, 2.5);
  }
  assert.deepEqual(projectBiliTime([], 1), {state:'pending', time:1});
  assert.deepEqual(projectBiliTime([], 1, seal(4)), {state:'uncertain', time:1});
  assert.deepEqual(projectBiliTime([], 6, seal(4)), {state:'gap', time:6});
});

test('local drift and previous jump corrections survive a sliding window and bounded historical reads', () => {
  const points = Array.from({length:40000}, (_, t) =>
    sample(50 + t + 0.05 * Math.sin(t), t * 0.9999));
  let reads = 0;
  const history = new Proxy(points, {get(target, key) { reads++; return target[key]; }});
  const time = 35000.5;
  aligned(history, 50 + time, time * 0.9999, undefined, 0.05);
  assert.ok(reads < 100);
  const window = [points[0], ...points.slice(34900,35020)];
  aligned(window, 50 + time, time * 0.9999, undefined, 0.05);
});

test('a verified short final pair joins the previous clock without a backward step at the last frame', () => {
  // Failure captured after a reconnect. The final 200 ms of media took
  // 198.712 ms to arrive. A 1 ms change in chat time used to lose 3.673 s.
  const points=[sample(2.115880,5.781),sample(3.107442,6.781),sample(3.306154,6.981)];
  const closed=seal(7.018);
  assert.deepEqual(projectBiliTime(points,3.108),{state:'pending',time:3.108});
  aligned(points,3.108,6.781561616812271,closed);
  aligned(points,3.306154,6.981,closed);
  let previous=0;
  for(let ms=3106;ms<=3310;ms++){
    const m=projectBiliTime(points,ms/1000,closed);
    assert.equal(m.state,'aligned');
    assert.ok(m.time>=previous,ms+'ms moved backwards');
    previous=m.time;
  }
  assert.equal(projectBiliTime(points,3.64,closed).state,'gap');
});

test('a short pair cannot authorize a new offset across an outage, a burst or an unverified tail',()=>{
  const a=sample(0,3),b=sample(1,4),last=sample(1.15,4.15);
  const unreliable=sample(1.15,4.15,5004.15,false);
  for (const points of [[b,last],[a,b,unreliable],[a,b,sample(1.15,4.15,83)],
    [a,b,sample(1.15,4.42)],[a,b,sample(1.15,3.7)],[a,b,sample(1.15,4.01)],
    [sample(0,2),b,last],[a,b,last,unreliable]]) {
    assert.deepEqual(projectBiliTime(points,1.08,seal(5)),{state:'uncertain',time:1.08});
  }
  for (const options of [seal(4.1),seal(0),{...seal(5),completeTail:false}])
    assert.deepEqual(projectBiliTime([a,b,last],1.08,options),{state:'uncertain',time:1.08});
  aligned([a,b,last],1.08,4.08,seal(5));
});

// The sampler sees a rapid forward composition step followed by a small
// negative step. Each marker is generated from an independent media clock,
// so applying the same erroneous projection to two streams cannot pass.
const reordered=(offset,count=14)=>Array.from({length:count},(_,i)=>{
  const t=0.5+i*0.5;
  return [sample(t-.012,offset+t-.267),sample(t+.012,offset+t+.267)];
}).flat();

test('repeated pairs of AVC samples keep the known media offset with bounded arrival jitter',()=>{
  for(const offset of [2.75,3.25,8]){
    const points=reordered(offset);
    for(let ms=750;ms<=6750;ms+=25){
      const elapsed=ms/1000;
      aligned(points,elapsed,elapsed+offset,seal(20));
      const partial=points.filter(point=>point.at<=elapsed+1.5);
      aligned(partial,elapsed,elapsed+offset);
    }
  }
});

test('grouped timing requires independent pairs and does not cross a missing picture or PTS reset',()=>{
  const first=reordered(3,4);
  const reset=reordered(3,5).map(p=>sample(p.at+2,p.output+2,p.input+83));
  assert.equal(projectBiliTime([...first,...reset],2.25,seal(12)).state,'uncertain');
  assert.equal(projectBiliTime(first.slice(0,4),.75,seal(7)).state,'uncertain');
  const untrusted=first.map((p,i)=>sample(p.at,p.output,p.input,i!==3));
  assert.equal(projectBiliTime(untrusted,1.25,seal(7)).state,'uncertain');
  const edge=first.at(-1);
  const jumped=[...first,sample(edge.at+10,edge.output+.03,edge.input+10)];
  assert.equal(projectBiliTime(jumped,6,seal(12)).state,'gap');
  assert.equal(projectBiliTime(first,3).state,'pending');
  assert.equal(projectBiliTime(first,3,seal(5.35)).state,'gap');
  assert.equal(projectBiliTime(first,3,seal(8)).state,'uncertain');
  assert.equal(projectBiliTime(first,3,{...seal(5.35),completeTail:false}).state,'uncertain');
});

// The video is buffered by seven seconds. Only packet delivery stops.
// The independent media timeline continues advancing throughout the pause.
function pausedPairs(count=6) {
  return reordered(7,28).map((p,i)=>i>=14 && i<14+2*count ?
    sample(3.512+count/2+(i-14)*.001,p.output,p.input) : p);
}

test('a video stall with a complete paired catch-up preserves the buffer through both edges',()=>{
  for (const count of [4,6,8,12]) {
    const points=pausedPairs(count);
    let previous=0;
    for (let ms=3450;ms<=3550+500*count;ms+=5) {
      const t=ms/1000,result=projectBiliTime(points,t,seal(25));
      assert.equal(result.state,'aligned');
      assert.ok(Math.abs(result.time-t-7)<.04);
      assert.ok(result.time>=previous);
      previous=result.time;
      for(let end=points.findIndex(p=>p.at>=t)+1;end<=points.length;end++) {
        const partial=projectBiliTime(points.slice(0,end),t);
        if (partial.state==='pending') continue;
        assert.deepEqual(partial,result);
        break;
      }
    }
  }
});

test('a delayed B frame inside the preceding pair does not erase the clock of a pause',()=>{
  const left=reordered(3,4);
  const drain=reordered(3,12).slice(8,20).map((p,i)=>sample(5.365+i*.001,p.output));
  for (const last of [4.932,5.2]) {
    const points=[...left,sample(2.35,last),sample(5.36,last-.03),...drain,...reordered(3,16).slice(20)];
    const memo={};
    let previous=0;
    for (let ms=2000;ms<=5600;ms+=5) {
      const at=ms/1000;
      const projected=projectBiliTime(points,at,{...seal(12),memo});
      assert.deepEqual(projected,projectBiliTime(points,at,seal(12)));
      assert.equal(projected.state,'aligned');
      assert.ok(Math.abs(projected.time-at-3)<.2);
      assert.ok(projected.time>=previous);
      previous=projected.time;
    }
  }
});

// Several pairs arrive close together before the pause. The last eight
// packets cover less than two seconds, but the preceding pairs establish
// a stable clock. Delivery then stops for three seconds and drains at once.
const boundaryTape=()=>{
 const lead=[[.45,4.22],[1.02,4.78],[1.86,5.61],[2.03,6.14],[2.63,6.67],
   [2.72,7.22],[3.18,7.76]].flatMap(([at,out])=>[sample(at,out),sample(at+.012,out+.533)]);
 const after=[[7.92,12.56],[8.11,12.73],[8.16,13.26],[9.20,13.76],[9.24,14.29],[10,14.66],[10.01,15.22],
   [10.6,15.18],[10.62,15.75],[11.6,16.15],[11.63,16.7]].map(([t,out])=>sample(t,out));
 return [...lead,sample(3.79,8.63),sample(6.90,8.53),sample(6.901,9.70,5009.70,false),
   sample(6.902,9.8),sample(6.903,10.4),sample(6.906,11),sample(6.907,11.56),...after];
};

test('both edges of a delivery pause stay on the fitted clock, independent of XML read boundaries',()=>{
  const tape=boundaryTape(),memo={};
  let previous=0;
  for(let ms=3210;ms<=10000;ms+=5) {
    const t=ms/1000;
    const result=projectBiliTime(tape,t,{...seal(18),memo});
    assert.equal(result.state,'aligned');
    assert.ok(result.time>=previous);
    assert.ok(Math.abs(result.time-t-4.84)<.21);
    previous=result.time;
    let first;
    for(let end=tape.findIndex(q=>q.at>=t)+1;end<=tape.length;end++) {
      const r=projectBiliTime(tape.slice(0,end),t);
      if (r.state!=='pending') {first=r;break;}
    }
    assert.deepEqual(first,result);
  }
  aligned(tape,3.455,8.295,seal(18),.001);
});

test('the edge fallback cannot cross a changed PTS origin or skip an untrusted non-burst sample',()=>{
  const tape=boundaryTape();
  for(const invalid of [tape.with(16,{...tape[16],input:tape[16].input+1.5}),
    tape.with(17,{...tape[17],reliable:false}),tape.map((p,i)=>i>15?{...p,input:p.input+8}:p)]) {
    for (const t of [4.2,6.902]) assert.equal(projectBiliTime(invalid,t,seal(18)).state,'uncertain');
  }
});

test('mixed single and paired samples use real PTS around a burst, not the burst arrival times',()=>{
  const left=reordered(3,4);
  const points=[...left,sample(2.35,5.2),sample(5.36,5.15),sample(5.39,5.75),
    ...[6.75,7.75,8.7].map((time,i)=>sample([5.45,5.52,5.65][i],time,5000+time,false)),
    ...[6,7,8,9].map(t=>sample(t,t+3))];
  assert.equal(projectBiliTime(points.slice(0,-2),4.1).state,'pending');
  const memo={};
  for(const t of [3,4.1,5,4.6,3.8]) {
    aligned(points,t,t+3,{...seal(13),memo},.1);
    assert.deepEqual(projectBiliTime(points,t),projectBiliTime(points,t,seal(13)));
  }
  for(const bad of [points.with(12,sample(5.45,6.75,5100,false)),
    points.with(11,sample(5.39,5.75,5005.75,false)),points.slice(0,-3)])
    assert.equal(projectBiliTime(bad,4.1,seal(13)).state,'uncertain');
});

test('paired catch-up requires both cadences, continuous saved frames and matching original PTS',()=>{
  const p=pausedPairs(),t=4.5;
  assert.equal(projectBiliTime(p.slice(0,26),t).state,'pending');
  const rejected=[
    p.slice(0,26),p.slice(10),p.filter((_,i)=>i<16 || i>=22),
    p.map((v,i)=>i===18?{...v,reliable:false}:v),
    p.map((v,i)=>i>=16?{...v,input:v.input+25}:v),
    p.map((v,i)=>i>=26?{...v,at:v.at+1}:v)
  ];
  for(const points of rejected) assert.equal(projectBiliTime(points,t,seal(25)).state,'uncertain');
  assert.equal(projectBiliTime(p,t,{...seal(25),completeTail:false}).state,'uncertain');
  const edge=p[13],jump=sample(edge.at+3,edge.output+.02,edge.input+3);
  assert.equal(projectBiliTime([...p.slice(0,14),jump],t,seal(25)).state,'gap');
});

test('a late receipt must not displace the final paired cadence of a sealed recording',()=>{
  const p=reordered(7,12),at=11.45;
  assert.equal(projectBiliTime(p,at).state,'pending');
  assert.equal(projectBiliTime(p,at,seal(13.6)).state,'gap');
  assert.equal(projectBiliTime(p,at,{...seal(13.6),completeTail:false}).state,'uncertain');
  assert.equal(projectBiliTime(p,at,seal(19)).state,'uncertain');
  assert.equal(projectBiliTime(p,12.5,seal(13.6)).state,'uncertain');
  assert.equal(projectBiliTime(p.slice(-4),at,seal(13.6)).state,'uncertain');
  const bad=p.with(-1,{...p.at(-1),reliable:false});
  assert.equal(projectBiliTime(bad,at,seal(13.6)).state,'uncertain');
});

test('a final B frame inside the preceding pair preserves its cadence without relaxing other steps',()=>{
  const p=reordered(3,4),last=p.at(-1);
  const t=last.at+.003,out=last.output-.167;
  const project=final=>projectBiliTime([...p,final],4,seal(5.35)).state;
  assert.equal(project(sample(t,out)),'gap');
  assert.equal(project(sample(t,out,5001+out)),'uncertain');
  assert.equal(project(sample(t,out,5000+out,false)),'uncertain');
  assert.equal(project(sample(t,p.at(-2).output-.01)),'uncertain');
  assert.equal(project(sample(t+.3,out)),'uncertain');
  assert.equal(projectBiliTime([...p,sample(t,out)],4).state,'pending');
});

test('a single late one-second sample must not move a comment ahead of its picture after catch-up',()=>{
  // Measured receipts in the 41-second outage replay. The 25.301 sample
  // arrived 640 ms late, then the source caught up without dropping frames.
  const points=[23.238284,24.238502,25.878550,26.241947,27.237216,28.239982]
    .map((at,i)=>sample(at,19.313+i,23.301+i));
  for (const paired of [false,true]) {
    for (const closed of [false,true]) {
      const options={closed,duration:26.006,paired,memo:{}};
      aligned(points,25.958,22.033,options,.01);
      aligned(points,25.06,21.134,options,.01);
      let previous=0;
      for(let t=24.2;t<=26.3;t+=.01) {
        const out=projectBiliTime(points,t,options);
        assert.equal(out.state,'aligned');
        assert.ok(out.time>=previous && Math.abs(out.time-t+3.926)<.01);
        previous=out.time;
      }
    }
    assert.equal(projectBiliTime(points.slice(0,4),25.958,{paired}).state,'pending');
  }
  // Different buffer depths, media cadences and scopes use the same rule.
  for (const origin of [0,17,4000]) for (const step of [.96,1,1.04]) for (const lag of [.38,.51,.65]) {
    const timed=Array.from({length:7},(_,i)=>sample(origin+i*step+(i===3?lag:0),i*step+1));
    for (const t of [2.04,2.9,3.01,3.75,3.99]) {
      aligned(timed,origin+t*step,1+t*step,seal(9),.001);
      aligned(timed,origin+t*step,1+t*step,{paired:false},.001);
    }
  }
  const moved = points.map((p,i)=>i<2?p:{...p,at:p.output+4.566});
  aligned(moved,25.958,21.392,seal(26.006),.01);
  const cut = points.map((p,i)=>i<3?p:{...p,input:p.input+4,at:p.at+4});
  assert.notEqual(projectBiliTime(cut,28,seal(26.006)).state,'aligned');
  for (const index of [1,3]) {
    const corrupt=points.with(index,{...points[index],input:3});
    const out=projectBiliTime(corrupt,25.958,seal(26.006));
    assert.ok(out.state!=='aligned' || Math.abs(out.time-22.033)>.05);
  }
});

test('a jittery beat between matching video clocks keeps the measured backlog, even on a partial read',()=>{
  // Two seconds of normal video, then one second arriving in 300 ms.
  // Neither last packet nor the beat on its own is evidence of a new clock.
  const points=[sample(0,8),sample(1,9),sample(2,10),sample(2.3,11),sample(3.3,12)];
  const t=2.15;
  assert.equal(projectBiliTime(points.slice(1),t).state,'pending');
  assert.equal(projectBiliTime(points.slice(1),t,seal(15)).state,'uncertain');
  aligned(points,t,10.5);
  aligned([...points,sample(4.9,13)],t,10.5,seal(15));
  assert.equal(projectBiliTime(points,t,{...seal(15),completeTail:false}).state,'uncertain');
  assert.equal(projectBiliTime(points,t,seal(10.4)).state,'uncertain');
  for (const broken of [sample(2.3,11,35),sample(2.3,11,5011,false),sample(2.3,13.5)]) {
    const altered=[...points.slice(0,3),broken,sample(3.3,broken.output+1,broken.input+1)];
    assert.equal(projectBiliTime(altered,t,seal(20)).state,'uncertain');
  }
});

test('a small negative composition step between two steady pairs cannot reverse adjacent messages',()=>{
  const points=[sample(0,2),sample(.7,2.6),sample(.88,2.567),sample(1.48,3.134)];
  let previous=0;
  for (let ms=670;ms<960;ms++) {
    const p=projectBiliTime(points,ms/1000,seal(4));
    assert.equal(p.state,'aligned');
    assert.ok(p.time>=previous,ms+'ms moved backwards');
    previous=p.time;
  }
  aligned(points,1.48,3.134,seal(4));
});

test('a fast pair between isolated samples has one center on both sides and at the boundary',()=>{
  const single=t=>sample(t,t+4.5);
  const points=[single(0),single(1),single(2),sample(2.99,7.23),sample(3.01,7.77),single(4),single(5)];
  assert.equal(hasPairedSteps(points),true);
  // The known media clock advances by exactly 1 s per second. Interpolating
  // to the first packet and then from the second creates a 540 ms jump.
  for(let ms=2100;ms<3900;ms+=5) {
    const t=ms/1000;
    aligned(points,t,t+4.5,seal(10));
    // Once all intervening singleton samples have arrived another pair
    // cannot extend the first series. The open file need not be sealed.
    aligned([...points,single(6)],t,t+4.5);
  }
  const during=points.slice(0,4);
  assert.equal(projectBiliTime(during,2.5).state,'pending');
  assert.equal(hasPairedSteps(during),false);
  const early=points.slice(0,3).concat(sample(2.99,7.23,30),...points.slice(4));
  assert.equal(projectBiliTime(early,3,seal(10)).state,'uncertain');
});

test('an XML read ending on the first side of a pair waits for its center and releases it without a footer',()=>{
  const points=[sample(0,2.5),sample(.05,3.03),sample(1.10,4.03),sample(2.61,5.33),
    sample(3.45,6.13),sample(3.45,6.73),sample(3.91,6.93),sample(3.91,7.46),
    sample(4.51,7.43),sample(4.51,7.99)];
  const t=2.89;
  // 800 ms of media in 840 ms looks steady. The next sample arrives
  // in the same tick, so the correct right endpoint is the pair center.
  assert.equal(projectBiliTime(points.slice(0,5),t).state,'pending');
  const expected=5.33+(6.43-5.33)/3;
  aligned(points.slice(0,8),t,expected);
  aligned(points,t,expected,seal(9));
});

test('an ordinary final beat does not wait for a delayed XML footer in an ungrouped file',()=>{
  const points=[sample(0,1.1),sample(1,2.1),sample(2,3.1),sample(2.96,4.06)];
  aligned(points,2.6,3.7);
  aligned(points,2.6,3.7,{paired:false});
});

test('skipping the grouped search for ordinary XML does not change local jitter or short-tail protection',()=>{
  const points=[sample(0,4),sample(1,5),sample(2,6),sample(2.32,7),sample(3.32,8),sample(3.47,8.4)];
  assert.equal(hasPairedSteps(points),false);
  for(const elapsed of [1,1.5,2.2,2.5,3.4]) {
    const ref=projectBiliTime(points,elapsed,seal(9));
    assert.deepEqual(projectBiliTime(points,elapsed,{...seal(9),paired:false}),ref);
  }
  assert.equal(projectBiliTime(points,3.4,seal(9)).state,'uncertain');
});

test('a slow beat at a stall edge must defer to the steady clocks across a complete catch-up',()=>{
  // The last frame before a burst arrives late. Four preceding samples
  // are on the old cadence, but the burst itself cannot be interpolated.
  const points=[sample(-3.631,.021),sample(-2.6,1.021),sample(-1.567,2.021),sample(-.91,2.741),
    sample(.341,2.781),sample(.457,3.781,5003.781,false),sample(1.149,4.781),sample(2.116,5.781)];
  for(const paired of [true,false]){
    assert.equal(projectBiliTime(points.slice(0,5),.139,{paired}).state,'pending');
    assert.equal(projectBiliTime(points.slice(0,6),.139,{paired}).state,'pending');
    aligned(points,.139,3.78,{...seal(6),paired},.002);
    aligned(points,.139,3.78,{paired},.002);
  }
});

test('a shared read window keeps exact frame boundaries when corrected receipts move backwards',()=>{
  const anchors=[sample(0),sample(1),sample(2),sample(2,2.04),sample(3,3.04),
    sample(7,3.12,5007),sample(8,4.12,5008),sample(9,5.12,5009)];
  const times=[.01,.02,.03,1,1.9,2,2.001,2,1.999,3,4,6,7,7.5,9,10,7.9,1.5,0];
  for (const options of [{},seal(5.2),{...seal(5.2),completeTail:false}]) {
    const memo={};
    for (const t of times) {
      const expected=projectBiliTime(anchors,t,options);
      assert.deepEqual(projectBiliTime(anchors,t,{...options,memo}),expected,'receipt '+t);
    }
  }
  assert.equal(projectBiliTime(anchors,2,seal(5.2)).time,2);
  assert.equal(projectBiliTime(anchors,4,seal(5.2)).state,'gap');
});
