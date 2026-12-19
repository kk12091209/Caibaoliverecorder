import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {FLV_HEADER} from '../server/ingest.js';
import {LinkmicIndex, linkmicAss} from '../server/linkmic.js';
import {LinkmicAvatars} from '../server/linkmic-avatars.js';
import {Store} from '../server/store.js';
import {linkmicEventAt, linkmicCards} from '../shared/linkmic-labels.js';
import {seiTag, linkmicSei} from './helpers/linkmic-sei.js';

// Seat numbers and the full-canvas crop follow the recorded 720×1280
// stream. Keep personal identifiers and avatar URLs out of the fixture.
const seat = (p, type=1) => ({p, type, uid_str:'link_'+p});
const appData = grids => ({
  ver:29, interactive_scene:12, ui_layout:43, channel_id:'998',
  canvas:{width:720,height:1280}, grids
});
const crop = {crop_x:0,crop_y:0,crop_w:720,crop_h:1280,stride_w:720,stride_h:1280};
const payload = (grids, at=0) => seiTag({app_data:appData(grids),live_crop:crop},100,at);

test('numbered Douyin seats use their position, not arrival order, and retain the audio-only guest',()=>{
  const grids=[2,1,0,3,5,4,8,6,7,9].map(p=>seat(p,p===1?2:1));
  const [event]=linkmicSei(payload(grids));
  assert.deepEqual(event.participants.map(p=>p.position),[0,1,2,3,4,5,6,7,8,9]);
  const [,right,anchor]=event.participants;
  assert.deepEqual(right,{x:.5,y:258/1280,w:.5,h:480/1280,linkId:'link_1',position:1,audioOnly:true});
  assert.deepEqual(anchor,{x:0,y:738/1280,w:.25,h:160/1280,linkId:'link_2',position:2});
  assert.equal(event.participants[9].y,898/1280);
});

test('unsupported crop, hidden seats, and ambiguous identities do not place cards on the video',()=>{
  const data=appData([seat(0),seat(1,2),{...seat(1),uid_str:'also_1'},null,
    {...seat(2),visible:0},seat(3,9),{...seat(4),uid_str:'link_9'},seat(9)]);
  const parse=(app_data,live_crop=crop)=>linkmicSei(seiTag({app_data,live_crop},100))[0];
  assert.deepEqual(parse(data).participants.map(p=>p.position),[0]);
  assert.deepEqual(parse(data,{...crop,crop_y:1}).participants,[]);
  assert.deepEqual(parse({...data,ui_layout:44}).participants,[]);
  assert.deepEqual(parse({...data,hide_micseat:true}).participants,[]);
});

test('recorded seats show saved names at lower left, switch avatars on and off, and clear an unoccupied tile',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-numbered-video-'));
  const store=new Store(root);
  let requests=0;
  const index=new LinkmicIndex(store,{resolver:{async linkmic(){requests++;return [];}}});
  t.after(async()=>{await index.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  const session=store.createSession({status:'finished'});
  const file=path.join(root,'scene.flv');
  const bytes=Buffer.concat([FLV_HEADER,
    payload([seat(2),seat(0),seat(1)],1),
    payload([seat(0),seat(1,2),seat(2)],2),
    payload([seat(0),seat(1),seat(2)],3),
    payload([seat(0),seat(2)],4)]);
  await fs.writeFile(file,bytes);
  const source=store.addSource(session.id,file);
  store.run('UPDATE sources SET duration=5,closed=2 WHERE id=?',source.id);
  store.setting('linkmic-index:'+source.id,{version:15,pos:bytes.length,mode:'original',complete:true});
  store.setting('douyin-session:'+session.id,{platform:'douyin',roomId:'998'});
  store.setting('linkmic-owner:'+source.id,{id:'102',name:'本房主播',roomId:'998'});
  for(const p of [0,1,2]){
    store.run('INSERT INTO linkmic_people(source,channel,link_id,id,name,avatar) VALUES(?,?,?,?,?,?)',
      source.id,'998','link_'+p,String(100+p),'参与者'+p,p===1?'d'.repeat(64):'');
  }
  await index.ensure(session.id);

  const events=index.events(session.id);
  const cards=at=>linkmicCards(linkmicEventAt(events,at),720,1280);
  const audio=cards(2.5)[1];
  assert.equal(audio.text,'参与者1');
  assert.equal(audio.align,'left');
  assert.equal(audio.left,360);
  assert.equal(audio.top,258);
  assert.equal(audio.bottom,738);
  assert.ok(audio.avatar.endsWith('d'.repeat(64)+'.png'));
  assert.equal(cards(1.5)[1].avatar,'');
  assert.equal(cards(3.5)[1].audioOnly,false);
  assert.equal(cards(4.5).some(c=>c.person.position===1),false);
  assert.equal(cards(2.5)[2].text,'本房主播');
  assert.equal(requests,0);
  const ass=linkmicAss(events,720,1280);
  assert.ok(ass.includes('参与者1')&&ass.includes('\\an1\\pos('));
});

async function liveFixture(t,linkmic,options={}) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-live-seat-')),store=new Store(root);
  const session=store.createSession(),file=path.join(root,'live.flv');
  await fs.writeFile(file,FLV_HEADER);
  const source=store.addSource(session.id,file);
  store.run('UPDATE sources SET duration=8 WHERE id=?',source.id);
  store.setting('douyin-session:'+session.id,{platform:'douyin',roomId:'998'});
  store.setting('linkmic-owner:'+source.id,{id:'100',name:'本房主播',roomId:'998'});
  const index=new LinkmicIndex(store,{resolver:{linkmic},avatars:options.avatars?.(store)});
  t.after(async()=>{await index.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  async function append(bytes) {
    await fs.appendFile(file,bytes);
    await index.ensure(session.id);
  }
  const roster=()=>Promise.all(index.refreshes.values());
  const cards=time=>linkmicCards(linkmicEventAt(index.events(session.id),time),720,1280);
  return {store,session,source,index,append,roster,cards};
}

const guest=(p,id=String(100+p))=>({linkId:'link_'+p,id,name:'嘉宾'+id});

test('a delayed ten-seat roster accepts a newcomer by link ID and ignores departed seats',async t=>{
  const pending=Promise.withResolvers();
  const f=await liveFixture(t,()=>pending.promise);
  await f.append(payload([seat(0)],1));
  await f.append(payload([seat(1),seat(0)],2));
  pending.resolve([guest(1),guest(0)]);
  await f.roster();
  assert.deepEqual(f.cards(1.5).map(c=>c.text),['本房主播']);
  assert.deepEqual(f.cards(2.5).map(c=>c.text),['本房主播','嘉宾101']);
  await f.append(payload([seat(0)],3));
  assert.deepEqual(f.cards(3.5).map(c=>c.text),['本房主播']);
});

test('a scene 20 camera can switch off and on within one roster interval, including the room owner',async t=>{
  const downloaded=[];
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhZkAAAAASUVORK5CYII=','base64');
  const f=await liveFixture(t,async()=>[{...guest(0),avatarUrl:'https://p3.douyinpic.com/fixture.png'}],{
    avatars:store=>new LinkmicAvatars(store,{request:async url=>{downloaded.push(url);return new Response(png);},normalize:async bytes=>bytes})
  });
  const frame=(type,time)=>seiTag({app_data:{ver:6,interactive_scene:20,ui_layout:7,channel_id:'998',
    grids:[{...seat(0,type),x:0,y:.2,w:.5,h:.4}]}},100,time);
  await f.append(frame(1,1));
  await f.roster();
  await f.append(Buffer.concat([frame(2,2),frame(1,3)]));
  f.store.run('UPDATE sources SET closed=2 WHERE id=?',f.source.id);
  await f.index.ensure(f.session.id);
  assert.equal(downloaded.length,1);
  assert.equal(f.cards(1.5)[0].avatar,'');
  assert.match(f.cards(2.5)[0].avatar,/\/linkmic-avatars\/.+\.png$/);
  assert.equal(f.cards(2.5)[0].text,'本房主播');
  assert.equal(f.cards(3.5)[0].audioOnly,false);
});

test('late results from a previous layout cannot attach to the current picture',async t=>{
  const pending=Promise.withResolvers();
  const f=await liveFixture(t,()=>pending.promise);
  await f.append(payload([seat(0),seat(1)],1));
  await f.append(seiTag({app_data:{ver:6,interactive_scene:20,ui_layout:7,channel_id:'998',
    grids:[{...seat(1),x:0,y:0,w:.5,h:.5}]}},100,2));
  pending.resolve([guest(1)]);
  await f.roster();
  assert.notEqual(f.cards(2.5)[0].text,'嘉宾101');
  assert.equal(f.store.get('SELECT COUNT(*) AS count FROM linkmic_people').count,0);
});

test('reused link IDs keep the confirmed history and mask ambiguous later identities',async t=>{
  let id='101';
  const f=await liveFixture(t,async()=>[guest(1,id)]);
  await f.append(payload([seat(1)],1));
  await f.roster();
  id='200';
  f.index.retry.clear(); // Simulate the next allowed refresh without sleeping.
  await f.append(payload([seat(1)],4));
  await f.roster();
  assert.equal(f.cards(2)[0].text,'嘉宾101');
  assert.equal(f.cards(5)[0].text,'连麦 link_1');
});
