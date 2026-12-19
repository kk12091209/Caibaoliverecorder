import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../server/store.js';
import {indexBiliChat} from '../server/bili-chat-sync.js';
import {audioGrid, lastVisibleFrame, smoothTime} from '../server/bili-clock-continuity.js';
import {flvTag} from './helpers/source-stream-fixture.js';

const audio={first:10,period:1024/48};
const point=(at,output,origin=0,reliable=true)=>({at,output,input:origin+output,reliable});
const receipt=(id,elapsed,bridge=false)=>({id,elapsed,bridge,user:'测试',text:'同文',color:'16777215'});
const events=points=>points.map(anchor=>({anchor}));
function observations(offset,origin,paired) {
  const pts=[point(-.5,.1,origin,false)];
  for (let n=1;n<offset;n++) pts.push(point(-.5+.08*n,n,origin,false));
  for (let n=0;n<=25;n++) {
    if (paired) pts.push(point(n-.01,n+offset-.27,origin),point(n+.01,n+offset+.27,origin));
    else pts.push(point(n,n+offset,origin));
  }
  return pts;
}

async function fixture(t,nextStart=34) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-continuity-'));
  const store=new Store(dir);
  t.after(async()=>{store.close();await fs.rm(dir,{recursive:true,force:true});});
  const session=store.createSession({room:123});
  function segment(name,start,duration) {
    const wall=new Date(1700000000000+start*1000).toISOString();
    const {id}=store.addSource(session.id,path.join(dir,name+'.flv'),start,wall,true);
    store.run('UPDATE sources SET duration=?,closed=2 WHERE id=?',duration,id);
    for (let n=0;n<duration;n+=2) store.run('INSERT INTO keyframes VALUES(?,?,0,?)',id,start+n,n);
    store.run('INSERT INTO chunks VALUES(?,0,?,?,?,1234)',id,start,start+duration,name);
    return store.get('SELECT * FROM sources WHERE id=?',id);
  }
  const old=segment('old',0,27),next=segment('next',nextStart,30);
  const read=(source,data,options={})=>store.transaction(()=>indexBiliChat(store,source,data,
    {closed:true,duration:source.duration,audio,...options}));
  const tape=source=>JSON.parse(store.get('SELECT window FROM bili_chat_clock WHERE source=?',source.id).window);
  const rows=()=>store.all('SELECT d.id,d.source,d.time,d.type,b.target FROM danmaku d LEFT JOIN bili_chat_bridge b ON d.id=b.message ORDER BY d.rowid');
  return {store,old,next,segment,read,tape,rows};
}

test('AAC phase needs a real AAC-LC header and ten continuous timestamps',()=>{
  const tag=flvTag(8,0,12);
  for (const mode of ['ok','gap','codec','short','late','rate','length']) {
    const xml={},probe={xmlState:()=>xml},head=flvTag(8,0,12,{header:true});
    head.writeUInt16BE(mode==='rate'?0x1780:mode==='length'?0x1194:0x1190,13);
    if (mode==='codec') head[11]=0x2f;
    const state={header:{audio:head.toString('base64')}};
    for(let i=0;i<(mode==='short'?9:10) && state.audioGrid!==null;i++)
      audioGrid(probe,{id:'sample'},state,tag,Math.round((mode==='late'?110:10)+i*audio.period)+(mode==='gap'&&i===6?6:0));
    assert.deepEqual(xml.audio,mode==='ok'?audio:undefined,mode);
  }
});

test('reset timestamps require aligned audio and keyframes before a sealed handoff can restore a message',async t=>{
  const f=await fixture(t);
  const first=events(observations(2,100,false));
  f.read(f.old,[...first,receipt('tail',25.2),receipt('gap',28,true),receipt('found',32.5,true)]);
  const prefix=events(observations(4.3,0,true));
  f.read(f.next,prefix.slice(0,26),{closed:false});
  assert.equal(f.tape(f.next).timing,undefined);
  f.read(f.next,prefix.slice(26),{closed:false});
  assert.equal(f.tape(f.next).timing.reference,4);
  assert.equal(f.rows()[2].type,'cb-gap');
  f.read(f.next,[]);
  f.read(f.next,[]);
  const [,gap,found]=f.rows();
  assert.equal(gap.type,'cb-gap');
  assert.equal(found.id,'found');
  assert.equal(found.source,f.old.id);
  assert.equal(found.target,f.next.id);
  assert.equal(found.type,'d');
  assert.ok(Math.abs(found.time-36.65)<.001);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM bili_chat_bridge WHERE target IS NOT NULL').n,1);
});

test('a reset cannot cross a missing packet, ambiguous segment, bad clock or changed XML',async t=>{
  for (const reason of ['no-audio','phase','rate','missing-key','inconsistent-key','chunk','simultaneous',
    'wall','unstable','unpaired','reordered','rewrite','xml','interrupted','bad-origin']) {
    const f=await fixture(t);
    f.read(f.old,[...events(observations(2,100,false)),receipt('receipt',32.5,true)]);
    const pts=observations(4.3,reason==='bad-origin'?136:0,reason!=='unpaired');
    const opts={};
    switch(reason){
      case 'no-audio':opts.audio=undefined;break;
      case 'phase':opts.audio={...audio,first:16};break;
      case 'rate':opts.audio={...audio,period:1024000/44100};break;
      case 'missing-key':f.store.run('DELETE FROM keyframes WHERE source=?',f.next.id);break;
      case 'inconsistent-key':f.store.run('UPDATE keyframes SET time=time+.05 WHERE source=? AND time=36',f.next.id);break;
      case 'chunk':f.store.run('DELETE FROM chunks WHERE source=?',f.next.id);break;
      case 'simultaneous':f.segment('ambiguous',34,20);break;
      case 'wall':f.next.wall='invalid';break;
      case 'unstable':for(const p of pts)if(p.at>8){p.input+=.65;p.output+=.65;}break;
      case 'reordered':pts[13].at-=2;break;
      case 'rewrite':pts[15].input+=10;break;
      case 'xml':f.read(f.next,events(pts.splice(0,4)),{closed:false,xmlAnchor:'a'});opts.xmlAnchor='b';break;
      case 'interrupted':opts.interrupted=true;break;
    }
    f.read(f.next,events(pts),opts);
    assert.equal(f.rows()[0].type,'cb-gap',reason);
    assert.equal(f.rows()[0].target,null,reason);
  }
});

test('a recovered handoff does not jump ahead of a waiting comment on a split XML',async t=>{
  const f=await fixture(t);
  f.read(f.old,[...events(observations(2,100,false)),receipt('first',25.4)],{closed:false});
  f.read(f.old,[receipt('second',32.5,true)],{closed:false});
  assert.equal(f.store.get('SELECT COUNT(*) n FROM bili_chat_wait').n,2);
  f.read(f.old,[]);
  f.read(f.next,events(observations(4.3,0,true)));
  assert.deepEqual(f.rows().map(r=>r.id),['first','second']);
  assert.equal(f.rows()[1].target,f.next.id);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM bili_chat_wait').n,0);
});

test('a shared PTS epoch only smooths locally supported timestamps within the jitter budget',async t=>{
  const f=await fixture(t);
  f.read(f.old,events(observations(2,100,false)));
  f.read(f.next,events(observations(4.3,132,true)),{audio:undefined});
  const fit=f.tape(f.next).timing;
  assert.equal(fit.reference,4);
  const span=[point(20,24.3,132),point(21,25.3,132)];
  const project=(points=span,timing=fit,at=20.5,time=24.8)=>smoothTime(timing,points,1,at,time,true,30);
  assert.ok(project()<24.8 && project()>=24.45);
  assert.equal(project(span,{},20.5),24.8);
  assert.equal(project(span,{...fit,reference:4.2},20.5,24.9),24.9);
  assert.equal(project(span,fit,15),24.8);
  assert.equal(project([span[0],point(21,25.3,135)]),24.8);
  assert.equal(project([span[0],point(23,27.3,132)]),24.8);
  assert.equal(project(span,fit,20.5,20),20);
  assert.equal(project(span,{...fit,reference:4.6},25.6,29.9),29.9);
});

test('sparse or dispersed pairs can confirm a handoff without retiming visible chat',async t=>{
  for (const kind of ['sparse','dispersed']) {
    const f=await fixture(t);
    f.read(f.old,[...events(observations(2,100,false)),receipt('found',32.5,true)]);
    const pts=observations(4.3,0,true).flatMap(p=>{
      const tick=Math.round(p.at);
      if (p.at<3 || p.at>=16) return [p];
      if (kind==='dispersed') return [tick>=9 ? point(p.at,p.output+.23) : p];
      if (tick%2===0) return p.at<tick ? [point(tick,tick+4.3)] : [];
      return [p];
    });
    f.read(f.next,events(pts));
    const fit=f.tape(f.next).timing;
    assert.equal(fit.reference,4,kind);
    assert.equal(f.rows()[0].target,f.next.id,kind);
    assert.equal(smoothTime(fit,[point(20,24.3),point(21,25.3)],1,20.5,24.8,true,30),24.8,kind);
  }
});

test('multiple arrivals within a single beat do not count as independent pairs',async t=>{
  const f=await fixture(t);
  f.read(f.old,[...events(observations(2,100,false)),receipt('found',32.5,true)]);
  const pts=observations(4.3,0,true).flatMap(p=>{
    const tick=Math.round(p.at);
    return p.at<tick && tick>=5 ? [point(tick-.04,tick+4.3),p] : [p];
  });
  f.read(f.next,events(pts));
  const fit=f.tape(f.next).timing;
  assert.equal(fit.paired,false);
  assert.equal(fit.reference,undefined);
  assert.equal(f.rows()[0].type,'cb-gap');
});

test('a precise later fit cannot make a dispersed original reference reliable',async t=>{
  const f=await fixture(t);
  const pts=observations(2,100,false).map(p=>p.at>=10 ? point(p.at,p.output+.24,100) : p);
  f.read(f.old,events(pts));
  f.read(f.next,events(observations(4.3,132,true)));
  const third=f.segment('third',68,30);
  f.read(third,events(observations(4.3,166,true)));
  for (const [source,origin] of [[f.next,132],[third,166]]) {
    const fit=f.tape(source).timing;
    assert.equal(fit.reference,4);
    assert.equal(smoothTime(fit,[point(20,24.3,origin),point(21,25.3,origin)],1,20.5,24.8,true,30),24.8);
  }
});

test('a repeated boundary preserves the previous clock without moving its own messages',async t=>{
  const f=await fixture(t,29);
  const tail=observations(2,100,false);
  tail[tail.length-1]=point(25,27.1,100);
  f.read(f.old,events(tail));
  const middle=f.next;
  const beats=observations(4.3,127,true);
  assert.equal(tail.at(-1).input,beats[0].input);
  f.read(middle,events(beats));
  const saved=f.tape(middle).timing;
  assert.equal(saved.carry,4);
  assert.equal(saved.reference,undefined);
  assert.equal(saved.previous,undefined);
  const next=f.segment('next-real',63,30);
  f.read(next,events(observations(4.1,161,true)));
  assert.equal(f.tape(next).timing.reference,4);
});

test('a real overlap cannot carry a reference, even when the timestamps differ by only 20 ms',async t=>{
  const f=await fixture(t,29);
  const tail=observations(2,100,false);
  tail[tail.length-1]=point(25,27.12,100);
  f.read(f.old,events(tail));
  const next=f.next;
  f.read(next,events(observations(4.3,127,true)));
  const fit=f.tape(next).timing;
  assert.equal(fit.carry,undefined);
  assert.equal(fit.reference,undefined);
  assert.equal(fit.previous,undefined);
});

test('a single ordinary interval can relay an established raw clock without becoming a bridge',async t=>{
  const f=await fixture(t);
  f.read(f.old,events(observations(2,100,false)));
  f.read(f.next,events(observations(4.3,132,true)));
  const normal=f.segment('ordinary',68,30);
  f.read(normal,events(observations(4.25,166,false)));
  const fit=f.tape(normal).timing;
  assert.equal(fit.carry,4);
  assert.equal(fit.reference,undefined);
  assert.equal(fit.previous,undefined);
  const restored=f.segment('restored',102,30);
  f.read(restored,events(observations(4.15,200,true)));
  assert.equal(f.tape(restored).timing.reference,4);
});

test('the last reordered frame can only recover an uncorrected receipt in its own final tick',async t=>{
  const f=await fixture(t),fit={reference:2,origin:100};
  const pts=[point(19.4,21.38,100),point(19.42,21.94,100),point(20,22.05,100)];
  const last=at=>lastVisibleFrame(f.store,f.old,fit,pts,at,22);
  assert.deepEqual(last(19.9995),{state:'aligned',time:21.94});
  assert.equal(last(20.0001),undefined);
  assert.equal(last(19.998),undefined);
  pts[2].reliable=false;
  assert.equal(last(20),undefined);
  pts[2].reliable=true;
  f.store.run('DELETE FROM chunks WHERE source=?',f.old.id);
  assert.equal(last(20),undefined);
});
