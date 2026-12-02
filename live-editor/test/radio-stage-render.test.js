import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {linkmicCards,isRadioStage} from '../shared/linkmic-labels.js';
import {linkmicAss} from '../server/linkmic.js';
import {avatarFilter,radioBackdropFilter} from '../server/linkmic-avatars.js';

const participants=[
  {position:0,host:true,owner:true,name:'HOST',linkId:'owner'},
  {position:1,name:'VOICE',linkId:'left',muted:true},
  {position:6,name:'GUEST',linkId:'six',speaking:true},
];
const event={mode:'radio',layout:'douyin-radio',source:'A',seatCount:8,time:1,end:3,participants};

test('radio seat coordinates stay tied to the platform positions; missing identities never slide into empty seats',()=>{
  const cards=linkmicCards(event,720,1280,256,256);
  assert.deepEqual(cards.map(g=>g.position),[0,1,2,3,4,5,6,7,8]);
  assert.equal(cards[0].x,360);assert.equal(cards[0].caption,'房主');
  assert.ok(cards[6].y>cards[1].y && cards[6].x>cards[1].x);
  assert.equal(cards[2].occupied,false);assert.equal(cards[2].text,'2 号麦');assert.equal(cards[2].caption,'');
  assert.match(cards[1].caption,/已闭麦/);assert.equal(cards[1].speaking,false);
  assert.match(cards[6].caption,/正在发言/);
  assert.equal(linkmicCards({...event,seatCount:undefined},720,1280).length,3);
  const ambiguous=linkmicCards({...event,participants:[...participants,{position:6,name:'OTHER',linkId:'other'}]},720,1280);
  assert.equal(ambiguous[6].occupied,false);assert.equal(ambiguous[6].text,'6 号麦');
  const conflictingHosts=linkmicCards({...event,participants:[...participants,{position:0,name:'OTHER',linkId:'other'}]},720,1280);
  assert.equal(conflictingHosts[0].occupied,false);assert.equal(conflictingHosts[0].text,'主麦');
  const guestOwner=linkmicCards({...event,participants:[{position:3,owner:true,name:'OWNER'}]},720,1280);
  assert.ok(guestOwner.every(card=>card.position!==0));assert.equal(guestOwner.find(card=>card.position===3).text,'OWNER');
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
  const guest=linkmicCards(selected,width,height)[6],cx=guest.x,cy=guest.avatarY+guest.avatarSize/2;
  const [r,g,b]=color(2,cx,cy);
  assert.ok(r>210&&g<40&&b<40,'target seat six contains the stored avatar');
  const empty=linkmicCards(selected,width,height)[2];
  const emptyRGB=color(2,empty.x,empty.avatarY+empty.avatarSize/2);
  assert.ok(emptyRGB[2]>emptyRGB[0]+20,'empty microphone has its own neutral disk');
  assert.ok(color(2,23,23)[1]>200,'foreground messages are not hidden by the backdrop');
  for(const frame of [0,3])assert.ok(color(frame,cx,cy)[0]>200&&color(frame,cx,cy)[1]>200,'native video returns outside the verified interval');
});
