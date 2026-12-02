import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {linkmicCards,linkmicEventAt,isRadioStage} from '../shared/linkmic-labels.js';
import {linkmicAss} from '../server/linkmic.js';
import {linkmicSei} from '../server/linkmic-sei.js';
import {avatarBudgetExceeded,avatarFilter,radioBackdropFilter} from '../server/linkmic-avatars.js';
import {exportPictureSize} from '../server/export-plan.js';
import {mergeRadioTimeline} from '../server/radio-roster.js';
import {RADIO_MOTION_SECONDS,withRadioMotion} from '../server/radio-motion.js';
import {seiTag} from './helpers/linkmic-sei.js';

const participants=[
  {position:0,host:true,owner:true,name:'HOST',linkId:'owner'},
  {position:1,name:'VOICE',linkId:'left',muted:true},
  {position:6,name:'GUEST',linkId:'six',speaking:true},
];
const event={mode:'radio',layout:'douyin-radio',source:'A',seatCount:8,time:1,end:3,participants};

test('the host is above at least eight guest places, and occupied cards are packed in microphone order',()=>{
  const cards=linkmicCards(event,720,1280,256,256);
  assert.deepEqual(cards.map(g=>g.position),[0,1,2,3,4,5,6,7,8]);
  assert.equal(cards[0].x,360);assert.equal(cards[0].caption,'房主');
  assert.ok(cards[2].y===cards[1].y && cards[2].x>cards[1].x);
  assert.equal(cards[2].person.position,6);
  assert.equal(cards[3].occupied,false);assert.equal(cards[3].text,'3 号麦');assert.equal(cards[3].caption,'');
  assert.match(cards[1].caption,/已闭麦/);assert.equal(cards[1].speaking,false);
  assert.match(cards[2].caption,/正在发言/);
  assert.equal(linkmicCards({...event,seatCount:undefined},720,1280).length,9);
  const ambiguous=linkmicCards({...event,participants:[...participants,{position:6,name:'OTHER',linkId:'other'}]},720,1280);
  assert.equal(ambiguous[2].occupied,false);assert.equal(ambiguous[2].text,'2 号麦');
  const conflictingHosts=linkmicCards({...event,participants:[...participants,{position:0,name:'OTHER',linkId:'other'}]},720,1280);
  assert.equal(conflictingHosts[0].occupied,false);assert.equal(conflictingHosts[0].text,'主麦');
  const guestOwner=linkmicCards({...event,participants:[{position:3,owner:true,name:'OWNER'}]},720,1280);
  assert.equal(guestOwner[0].occupied,true);assert.equal(guestOwner[0].text,'OWNER');
  const uncertified={...event,layout:undefined};
  assert.equal(isRadioStage(uncertified),false);assert.deepEqual(linkmicCards(uncertified,720,1280),[]);
  assert.equal(isRadioStage({...uncertified,syntheticRadioVideo:true}),true);
});

test('captions display only for the exact active microphone and keep literal ASS text inside the right-hand area',()=>{
  const cue={position:6,linkId:'six',text:'Hello{world}\\N '+('示例'.repeat(48))};
  const active={...event,radioSubtitle:cue};
  const lines=linkmicCards(active,720,1280).filter(g=>g.subtitle);
  assert.equal(lines[0].text,'GUEST');assert.equal(lines.length,4);
  assert.ok(lines.every(g=>g.left>720*.63 && g.right<=720));
  assert.match(lines.at(-1).text,/…$/);
  assert.match(linkmicAss([active],720,1280),/｛world｝/);
  assert.equal(linkmicCards({...event,radioSubtitle:{...cue,linkId:'old'}},720,1280).some(g=>g.subtitle),false);
  assert.equal(linkmicCards({...event,radioSubtitle:{...cue,position:1}},720,1280).some(g=>g.subtitle),false);
});

test('voice stage grows after eight guests and keeps at most 30 positions, including a host sitting at a high number',()=>{
  for(const total of [1,8,9,10,14,20,30,31,40]) {
    const count=Math.min(total,30),position=(count-1)*2;
    const list=Array.from({length:total-1},(_,i)=>({position:(i+1)*2,name:'嘉宾'+i,linkId:'p'+i}));
    const last=list[count-2], owner={...participants[0],position:100};
    const show={...event,seatCount:100,participants:[owner,...list.slice().reverse()],
      ...(last&&{radioSubtitle:{position,linkId:last.linkId,text:'正在发言'}})};
    const cards=linkmicCards(show,720,1280),seats=cards.filter(x=>x.position!==undefined);
    assert.equal(seats.length,Math.max(count,9));
    assert.equal(seats[0].person,owner);
    assert.equal(seats.filter(x=>x.occupied).length,count);
    assert.ok(seats.every(x=>x.avatarX>=0&&x.bottom<=1280&&x.left>=0&&x.right<=720));
    if(last){
      assert.ok(seats.some(card=>card.person===last));
      assert.equal(cards.find(x=>x.subtitle).text,last.name);
    }
    if(total>30){
      const hidden=list[29];
      const next=linkmicCards({...show,radioSubtitle:{position:hidden.position,linkId:hidden.linkId,text:'不显示的嘉宾'}},720,1280);
      assert.ok(!next.some(x=>x.subtitle));
      assert.ok(!next.some(x=>x.person===hidden));
    }
  }
});

test('two simultaneous arrivals add the third row without moving existing cards',()=>{
  const people=Array.from({length:13},(_,position)=>({position,name:'嘉宾'+position,linkId:'p'+position,owner:position===0}));
  const cards=count=>linkmicCards({...event,participants:people.slice(0,count)},720,1280);
  const geometry=cards=>cards.map(({x,avatarX,avatarY,avatarSize,y})=>[x,avatarX,avatarY,avatarSize,y]);
  const before=cards(8),after=cards(10),full=cards(13);
  assert.equal(before.length,9);
  assert.equal(after.length,10);
  assert.deepEqual(geometry(after.slice(0,9)),geometry(before));
  assert.deepEqual(geometry(full.slice(0,10)),geometry(after));
  assert.equal(after[8].person.linkId,'p8');
  assert.equal(after[9].person.linkId,'p9');
  assert.ok(full[9].top>full[5].bottom);
  assert.ok(full.at(-1).bottom<1280);
});

test('sixteen to eleven closes the gaps and moves surviving avatars from their previous coordinates',()=>{
  const people=Array.from({length:16},(_,position)=>({position,name:'嘉宾'+position,linkId:'p'+position,owner:position===0}));
  const remaining=people.filter(person=>![2,5,8,12,13].includes(person.position));
  const timeline=[{...event,time:0,end:1,participants:people},{...event,time:1,end:2,participants:remaining}];
  const rendered=withRadioMotion(timeline);
  const cards=time=>linkmicCards(linkmicEventAt(rendered,time),720,1280);
  const before=cards(.99),start=cards(1),middle=cards(1.14),after=cards(1.3);
  const pose=p=>[p.avatarX,p.avatarY,p.avatarSize];
  assert.deepEqual(after.map(c=>c.person?.position),remaining.map(p=>p.position));
  assert.deepEqual(after.map(c=>c.position),Array.from({length:11},(_,position)=>position));
  assert.deepEqual(start.map(pose),before.filter(c=>remaining.includes(c.person)).map(pose));
  assert.notDeepEqual(middle.map(pose),start.map(pose));
  assert.notDeepEqual(middle.map(pose),after.map(pose));
});

test('moving seats follow the media time and a clipped lookback yields the same layout after rapid changes',()=>{
  const people=Array.from({length:20},(_,position)=>({position,name:'嘉宾'+position,linkId:'p'+position,owner:position===0}));
  const timeline=[
    {...event,time:0,end:1,participants:people.slice(0,10)},
    {...event,time:1,end:1.11,participants:people.slice(0,16)},
    {...event,time:1.11,end:2,participants:people.slice(0,10)},
  ];
  const track=withRadioMotion(timeline),card=(events,time)=>linkmicCards(linkmicEventAt(events,time),720,1280).find(p=>p.person?.linkId==='p5');
  const pose=g=>[g.avatarX,g.avatarY,g.avatarSize].map(value=>Math.round(value*1000));
  assert.deepEqual(pose(card(track,.99)),pose(card(track,1)));
  assert.notDeepEqual(pose(card(track,1)),pose(card(track,1.12)));
  assert.deepEqual(pose(card(track,1.4)),pose(card(track,.99)));
  for(const time of [1.02,1.09,1.12,1.21,1.29,1.36,1.42]){
    const from=time-RADIO_MOTION_SECONDS-.04;
    const clipped=withRadioMotion(timeline.filter(e=>e.end>from).map(e=>({...e,time:Math.max(e.time,from)})));
    assert.deepEqual(pose(card(clipped,time)),pose(card(track,time)));
  }
});

test('only a pure chorus selection gets a portrait canvas; mixed audio/video retains its native composition',()=>{
  const channel='998',time={source:'A',time:0,end:3},info={width:720,height:540,fps:30};
  const chorus={...time,channel,scene:9,layoutId:61,layout:'douyin-radio',participants:[{linkId:'voice',speaking:true}]};
  const roster={...time,channel,scene:9,layoutId:61,seatCount:29,participants:[{position:1,linkId:'voice',name:'语音嘉宾'}]};
  const app_data={ver:15,interactive_scene:8,ui_layout:7,channel_id:channel,canvas:{width:360,height:640},
    grids:[{p:-1,type:1,uid_str:'host'},{p:3,type:1,uid_str:'camera'},{p:4,type:2,uid_str:'voice'}]};
  const [mixed]=linkmicSei(seiTag({app_data},100));
  const visual={...mixed,...time,time:1,end:2};
  const events=mergeRadioTimeline([{...chorus,end:1},visual,{...chorus,time:2}],[roster],'A');
  const source={id:'A',start:0,duration:3};
  assert.deepEqual(exportPictureSize(info,[source],events,[{start:0,end:1}]),{width:720,height:1280});
  assert.deepEqual(exportPictureSize(info,[source],events),{width:720,height:540});
  assert.deepEqual(events.map(isRadioStage),[true,false,true]);
  assert.equal(radioBackdropFilter([events[1]],{}),'');
  assert.equal(linkmicCards(events[0],720,540).find(card=>card.position===0).x,360);
  assert.ok(linkmicCards(events[0],720,540).every(card=>card.left>=200&&card.right<=520));
  const cards=linkmicCards(events[1],720,540);
  assert.equal(cards.find(card=>card.person.linkId==='camera').audioOnly,false);
  assert.equal(cards.find(card=>card.person.linkId==='voice').audioOnly,true);
  assert.equal(cards.find(card=>card.person.linkId==='voice').radio,undefined);
});

test('FFmpeg renders confirmed radio only in its time window and keeps visible messages above its backdrop',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-radio-stage-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg';
  const run=args=>execFileSync(ffmpeg,['-hide_banner','-v','error',...args],{cwd:dir,maxBuffer:3*1024*1024});
  const png=run(['-f','lavfi','-i','color=red:s=48x48','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1']);
  const selected={...event,participants:participants.map(p=>p.position===6?{...p,avatar:'a'.repeat(64)}:p)};
  const get=(sql,source)=>{assert.match(sql,/linkmic_avatars/);assert.equal(source,'A');return {png};};
  const width=360,height=640,events=[selected],opts={from:0,to:4,sourceWidth:256,sourceHeight:256};
  const cards=await avatarFilter({get},events,width,height,dir,opts);
  await fs.writeFile(path.join(dir,'names.ass'),linkmicAss(events,width,height,opts));
  const graph=[radioBackdropFilter(events,opts),'drawbox=x=18:y=18:w=10:h=10:color=lime:t=fill',cards,'ass=names.ass'].join(',');
  const out=run(['-f','lavfi','-i','color=yellow:size=360x640:rate=1:duration=4','-vf',graph,'-threads','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1']);
  const color=(frame,x,y)=>{
    const at=(frame*width*height+Math.floor(y)*width+Math.floor(x))*3;
    return [...out.subarray(at,at+3)];
  };
  const stage=linkmicCards(selected,width,height);
  const guest=stage.find(card=>card.person?.position===6),cx=guest.x,cy=guest.avatarY+guest.avatarSize/2;
  const [r,g,b]=color(2,cx,cy);
  assert.ok(r>210&&g<40&&b<40,'target seat six contains the stored avatar');
  const empty=stage.find(card=>!card.occupied);
  const emptyRGB=color(2,empty.x,empty.avatarY+empty.avatarSize/2);
  assert.ok(emptyRGB[2]>emptyRGB[0]+20,'empty microphone has its own neutral disk');
  assert.ok(color(2,23,23)[1]>200,'foreground messages are not hidden by the backdrop');
  for(const frame of [0,3])assert.ok(color(frame,cx,cy)[0]>200&&color(frame,cx,cy)[1]>200,'native video returns outside the verified interval');
});

test('9 to 30 dynamic seats reuse one PNG decoder per avatar and limit long participant turnover',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-radio-avatars-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const people=Array.from({length:60},(_,index)=>({position:index%30,linkId:'mic-'+index,
    name:'Guest '+index,avatar:index.toString(16).padStart(64,'0'),owner:index%30===0}));
  const growing=Array.from({length:22},(_,n)=>({...event,source:'one',time:n,end:n+1,participants:people.slice(0,n+9)}));
  const graph=await avatarFilter({get:()=>({png:Buffer.from('fixture')})},withRadioMotion(growing),720,1280,dir);
  assert.equal(graph.match(/movie=/g).length,30);
  assert.match(graph,/eval=frame/);
  const turnover=[growing.at(-1),{...event,source:'one',time:22,end:28,participants:people.slice(30)}];
  await assert.rejects(avatarFilter({get:()=>assert.fail('check number of inputs before preparing PNGs')},turnover,720,1280,dir),
    {code:avatarBudgetExceeded});
});
