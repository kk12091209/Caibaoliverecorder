import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../server/store.js';
import {GiftIcons,giftIconKey} from '../server/gift-icons.js';
import {officialUrls} from '../server/official-gifts.js';
import {giftFromXml,giftMessages,saveGift} from '../server/gifts.js';
import {giftCatalog,freezeGiftArt,saveAppearance,savedAppearance} from '../server/gift-appearance.js';
import {builtin,emptyAppearance,giftKey} from '../shared/gift-appearance.js';
import {Media} from '../server/media.js';
import {Ingestor} from '../server/ingest.js';

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
const url='https://i0.hdslb.com/bfs/live/festival.png',key=giftIconKey(url);
const original=Buffer.from(builtin('flower'),'base64');
async function fixture(t){
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-gift-upgrade-'));
  const data=path.join(root,'data'),file=path.join(root,'historical.flv');
  const store=new Store(data),session=store.createSession({status:'finished',title:'历史素材'});
  const source=store.addSource(session.id,file,0,'2026-01-01T00:00:00Z',true);
  const gift=giftFromXml('gift',{giftid:'999998',giftname:'冬日烟花',ts:.3,user:'观众',icon:url},source,1);
  const f={root,file,store,session,source,gift,reopen(request){
    f.store.close();
    f.store=new Store(data);
    f.store.giftIcons=new GiftIcons(f.store,{ffmpeg,request});
    return f.store;
  }};
  t.after(async()=>{await f.media?.close();f.store.close();await fs.rm(root,{recursive:true,force:true});});
  return f;
}
async function until(check){
  for(let i=0;i<300;i++){if(check())return;await delay(20);}
  assert.fail('background icon work did not finish');
}

test('recording automatically archives unseen art once, even with a stalled request and a gift burst',async t=>{
  const f=await fixture(t),{store,gift}=f;
  let requests=0;
  const gate=Promise.withResolvers();
  store.giftIcons=new GiftIcons(store,{ffmpeg,request:async()=>{
    requests++;await gate.promise;return new Response(original);
  }});
  assert.throws(()=>store.transaction(()=>{saveGift(store,gift);throw Error('rollback');}));
  assert.equal(store.get('SELECT count(*) n FROM gift_icon_jobs').n,0);
  saveGift(store,gift);
  await until(()=>requests===1);
  store.transaction(()=>{
    for(let i=0;i<1000;i++)saveGift(store,{...gift,id:`burst-${i}`,time:i+1});
  });
  assert.equal(store.get('SELECT count(*) n FROM gift_events').n,1001);
  assert.equal(store.get('SELECT count(*) n FROM gift_icon_jobs').n,1);
  gate.resolve();
  await until(()=>store.get('SELECT 1 FROM gift_icon_jobs WHERE due IS NULL'));
  const png=Buffer.from(store.get('SELECT png FROM gift_icons WHERE key=?',key).png);
  assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[64,64]);
  assert.equal(requests,1);
  store.run('DELETE FROM gift_events');
  const offline=f.reopen(async()=>{requests++;throw Error('offline');});
  const entry=giftCatalog(offline).find(g=>g.giftId===gift.giftId);
  assert.deepEqual([entry.platform,entry.name,entry.iconUrl],['bilibili',gift.name,`/api/gift-icons/${key}.png`]);
  assert.deepEqual(await offline.giftIcons.get(key),png);
  assert.equal(requests,1);
});

test('ID-only artwork retries after a restart, survives eviction and a later change of URL',async t=>{
  const f=await fixture(t),{store,gift}=f;
  let requests=0;
  store.giftIcons=new GiftIcons(store,{ffmpeg,request:async target=>{
    if(target===url){requests++;throw Error('offline');}
    return Response.json({data:{list:[{id:gift.giftId,name:gift.name,img_basic:url}]}});
  }});
  saveGift(store,{...gift,icon:''});
  await until(()=>store.get('SELECT attempts FROM gift_icon_jobs WHERE key=?',key)?.attempts===1);
  assert.ok(store.get('SELECT due FROM gift_icon_jobs WHERE key=?',key).due>Date.now());
  store.run('UPDATE gift_icon_jobs SET due=0');
  const next=f.reopen(async()=>{requests++;return new Response(original);});
  await until(()=>next.get('SELECT 1 FROM gift_icon_jobs WHERE key=? AND due IS NULL',key));
  assert.equal(requests,2);
  assert.equal(next.get('SELECT icon FROM gift_sources WHERE gift_id=?',gift.giftId).icon,url);
  const nextUrl='https://i0.hdslb.com/bfs/live/new.png';
  saveGift(next,{...gift,id:'second',icon:nextUrl,time:1});
  assert.ok(next.get('SELECT 1 FROM gift_icon_jobs WHERE key=?',giftIconKey(nextUrl)));
  next.run(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<1024)
    INSERT INTO gift_icons SELECT printf('%064x',n),?,? FROM ids`,original,Date.now());
  const browsed=officialUrls.keys().next().value;
  assert.ok(await next.giftIcons.get(browsed));
  assert.ok(next.get('SELECT 1 FROM gift_icons WHERE key=?',browsed));
  assert.ok(next.get('SELECT 1 FROM gift_icons WHERE key=?',key));
  assert.equal(next.get('SELECT count(*) n FROM gift_icons WHERE key NOT IN (SELECT key FROM gift_icon_jobs)').n,1024);
});

test('a name-only database upgrades in batches, and an archive write failure cannot discard paid events',async t=>{
  const f=await fixture(t),{gift,store,session}=f;
  for(let i=0;i<70;i++)saveGift(store,{...gift,id:String(i),name:'舰长',type:'guard'});
  store.db.exec('ALTER TABLE gift_events DROP COLUMN gift_id; ALTER TABLE gift_events DROP COLUMN icon');
  const next=f.reopen(async()=>{throw Error('offline');});
  next.giftIcons.archive.backfill();
  await until(()=>next.setting('gift-icon-backfill-v1')==='done');
  assert.equal(next.get('SELECT COUNT(*) n FROM gift_icon_jobs').n,1);
  assert.equal(giftMessages(next,session.id).length,70);
  assert.equal(giftCatalog(next).filter(g=>g.name==='舰长'&&g.type==='guard').length,1);
  next.db.exec(`CREATE TRIGGER fail_art BEFORE INSERT ON gift_icon_jobs BEGIN SELECT RAISE(ABORT,'optional write failed'); END`);
  next.transaction(()=>saveGift(next,gift));
  assert.equal(next.get('SELECT COUNT(*) n FROM gift_events').n,71);
});

test('legacy database and original media survive upgrade, offline replay, custom art, reset and real dual export',async t=>{
  const f=await fixture(t),{root,store,gift,file,session,source}=f;
  execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color=c=0x172634:s=640x360:r=15','-f','lavfi','-i','sine=frequency=440',
    '-t','3','-c:v','libx264','-preset','ultrafast','-g','15','-c:a','aac','-f','flv',file]);
  const video=await fs.readFile(file);
  const ingest=new Ingestor(store);
  for(let i=0;i<12;i++)await ingest.tick();
  const xml='<i><gift ts="0.3" giftname="冬日烟花" user="观众"/></i>';
  await fs.writeFile(source.xml,xml);
  saveGift(store,gift);
  const brokenUrl='https://i0.hdslb.com/bfs/live/broken.png';
  saveGift(store,{...gift,id:'bad',giftId:'',name:'未命名旧礼物',icon:brokenUrl,time:.6});
  saveGift(store,{...gift,id:'no-image',giftId:'',name:'无图片',icon:'',time:.9});
  store.run('INSERT INTO gift_icons VALUES(?,?,0)',key,original);
  store.run('INSERT INTO gift_icons VALUES(?,?,0)',giftIconKey(brokenUrl),original.subarray(0,42));
  const events=store.all('SELECT * FROM gift_events ORDER BY id');
  // Simulate an installation which only knew gift_events and gift_icons.
  store.db.exec('DROP TABLE gift_icon_jobs; DROP TABLE gift_sources; DROP TABLE gift_images');
  const upgraded=f.reopen(async()=>{throw Error('offline');});
  upgraded.giftIcons.archive.backfill();
  const replay=giftMessages(upgraded,session.id);
  assert.equal(replay.length,3);
  assert.equal(replay[0].iconUrl,`/api/gift-icons/${key}.png`);
  assert.deepEqual(await upgraded.giftIcons.get(key),original);
  const choice={...emptyAppearance(),icons:{[giftKey(gift)]:{name:gift.name,art:'star'}}};
  saveAppearance(upgraded,choice);
  const job={giftStyle:{}};
  await freezeGiftArt(upgraded,job,[{...gift}],savedAppearance(upgraded));
  saveAppearance(upgraded,emptyAppearance());
  assert.equal(job.giftIcons.star,builtin('star'));
  const media=f.media=new Media(upgraded,{ffmpeg,ffprobe,exportAcceleration:'software'});
  const run=media.work.bind(media);media.work=()=>{};
  const result=await media.enqueue(session.id,{scope:'full',mode:'dual',giftsEnabled:true,exportDirectory:path.join(root,'out')});
  saveAppearance(upgraded,choice);
  media.work=run;await run();
  const row=upgraded.get('SELECT * FROM jobs WHERE id=?',result.id||result.jobs[0].id);
  assert.equal(row.status,'done',row.error);
  const output=JSON.parse(row.data);
  assert.equal(output.giftIcons[key],original.toString('base64'));
  assert.equal(output.gifts.filter(g=>g.noArtwork).length,2);
  for(const path of [row.file,output.output.danmakuFile]){
    const streams=JSON.parse(execFileSync(ffprobe,['-v','error','-show_entries','stream=codec_type','-of','json',path])).streams;
    assert.deepEqual(streams.map(s=>s.codec_type).sort(),['audio','video']);
  }
  assert.deepEqual(upgraded.all('SELECT * FROM gift_events ORDER BY id'),events);
  assert.deepEqual(await fs.readFile(file),video);
  assert.equal(await fs.readFile(source.xml,'utf8'),xml);
});
