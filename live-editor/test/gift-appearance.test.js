import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../server/store.js';
import {Ingestor} from '../server/ingest.js';
import {Media} from '../server/media.js';
import {GiftIcons,giftIconKey} from '../server/gift-icons.js';
import {giftFromXml,saveGift} from '../server/gifts.js';
import {excludedMessages} from '../server/message-feed.js';
import {freezeGiftArt,giftCatalog,giftImage,importGiftImage,saveAppearance,savedAppearance} from '../server/gift-appearance.js';
import {DEFAULT_GIFT_STYLE} from '../shared/gifts.js';
import {giftTimeline,superChatTier} from '../shared/gift-layout.js';
import {giftSubtitles} from '../server/gift-render.js';
import {backgroundFrame,builtin,emptyAppearance,giftKey,selectedArt} from '../shared/gift-appearance.js';
import {officialGifts,officialIcon} from '../server/official-gifts.js';

const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe';
function ico(name){
  const png=Buffer.from(builtin(name),'base64');
  const header=Buffer.from('00000100010060600000010020000000000016000000','hex');
  header.writeUInt32LE(png.length,14);
  return Buffer.concat([header,png]).toString('base64');
}
async function fixture(t){
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'appearance-'));
  const data=path.join(root,'data');
  function open(){
    const store=new Store(data);
    store.giftIcons=new GiftIcons(store,{ffmpeg,request:async()=>{throw Error('offline');}});
    return store;
  }
  const f={store:open(),root,reopen(){f.store.close();f.store=open();}};
  t.after(async()=>{await f.media?.close();f.store.close();await fs.rm(root,{recursive:true,force:true});});
  return f;
}

test('offline presets bind once; ID, type, platform and independent resets stay isolated',async t=>{
  const {store}=await fixture(t);
  assert.deepEqual(savedAppearance(store),emptyAppearance());
  assert.ok(officialGifts.length>1000);
  assert.deepEqual(officialGifts.filter(g=>g.type==='guard').map(g=>g.name),['舰长','提督','总督']);
  for(const g of officialGifts)assert.equal(g.iconUrl,`/api/gift-icons/${giftIconKey(officialIcon(g))}.png`);
  const session=store.createSession({status:'finished'}),source=store.addSource(session.id,'fixture.flv');
  const a=giftFromXml('gift',{giftid:1,giftname:'火箭',ts:1},source,1);
  const b={...a,giftId:'2',id:'b'},c={...a,platform:'douyin',id:'c'},d={...a,type:'guard',id:'d'};
  const style={...DEFAULT_GIFT_STYLE,textScale:120,giftHeight:80,scPreview:true,minBilibili:25};
  store.setting('gift-style',style);
  const value={icons:{'bilibili:gift:name:火箭':{art:'star',name:a.name,preset:true}},background:'sea'};
  saveAppearance(store,value);
  for(const g of [a,b,c,d])saveGift(store,g);
  assert.equal(giftCatalog(store).filter(g=>g.name==='火箭').length,4);
  assert.deepEqual(excludedMessages(store,session.id,[a.id,b.id],true).map(g=>g.giftId),['1','2']);
  const bound=savedAppearance(store);
  assert.equal(selectedArt(bound,a),'star');
  for(const g of [b,c,d])assert.equal(selectedArt(bound,g),undefined);
  bound.icons[giftKey(c)]={name:c.name,art:'flower'};
  delete bound.icons[giftKey(a)];
  saveAppearance(store,bound);
  assert.equal(selectedArt(savedAppearance(store),c),'flower');
  assert.equal(savedAppearance(store).background,'sea');
  saveAppearance(store,{...bound,background:''});
  assert.equal(selectedArt(savedAppearance(store),c),'flower');
  saveAppearance(store,emptyAppearance());
  assert.deepEqual(store.setting('gift-style'),style);
  assert.equal(giftCatalog(store).filter(g=>g.name==='火箭').length,4);
});

test('new seasonal gifts refresh once, survive delisting and restart without replacing custom choices',async t=>{
  const f=await fixture(t),{store}=f,icons=store.giftIcons;
  const gift={platform:'bilibili',type:'gift',giftId:'99887766',name:'节日焰火'};
  const icon='https://i0.hdslb.com/bfs/live/holiday.png',newLook='https://i0.hdslb.com/bfs/live/changed.png';
  const list=[{id:gift.giftId,name:gift.name,img_basic:icon},{id:1,name:'辣条',img_basic:newLook}];
  let count=0;
  icons.request=async url=>{
    if(url===icon)return new Response('icon');
    count++;return Response.json({data:{list}});
  };
  icons.normalize=async()=>Buffer.from(builtin('flower'),'base64');
  const event={...gift};
  await Promise.all([icons.enrich([event]),icons.refresh(),icons.refresh()]);
  assert.equal(event.icon,icon);assert.equal(count,1);
  assert.equal(icons.resolve({...gift,giftId:'1'}),newLook);
  assert.equal(icons.resolve({...gift,platform:'douyin'}),'');
  assert.equal(giftCatalog(store).find(g=>g.giftId===gift.giftId).iconUrl,event.iconUrl);
  assert.equal((await icons.get(giftIconKey(icon))).toString('base64'),builtin('flower'));
  saveAppearance(store,{...emptyAppearance(),icons:{[giftKey(gift)]:{art:'star',name:gift.name}}});
  list.shift();icons.catalogUntil=0;
  assert.equal(await icons.refresh(),false);
  assert.equal(await icons.refresh(true),true);
  f.reopen();
  assert.equal(f.store.giftIcons.resolve(gift),icon);
  assert.equal(selectedArt(savedAppearance(f.store),gift),'star');
  saveAppearance(f.store,emptyAppearance());
  const job={giftStyle:{}};
  await freezeGiftArt(f.store,job,[gift],savedAppearance(f.store));
  assert.ok(job.giftIcons[giftIconKey(icon)]);
});

test('Douyin artwork is learned by ID; unknown gifts export as text only',async t=>{
  const {store}=await fixture(t);
  const session=store.createSession({status:'finished'}),source=store.addSource(session.id,'fixture.flv');
  const gift=giftFromXml('gift',{ts:1,platform:'douyin',giftid:1,giftname:'限定',icon:'https://p3-webcast.douyinpic.com/gift.png'},source,1);
  saveGift(store,gift);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(store.giftIcons.resolve(gift),gift.icon);
  assert.notEqual(store.giftIcons.resolve({...gift,platform:'bilibili'}),gift.icon);
  const unknown={...gift,giftId:'2',icon:''},job={giftStyle:{}};
  await freezeGiftArt(store,job,[unknown],emptyAppearance());
  assert.equal(unknown.noArtwork,true);assert.deepEqual(job.giftIcons,{});
});

test('local images survive deletion and restart, deduplicate, validate and fall back to the official cache on corruption',async t=>{
  const f=await fixture(t);
  const file=path.join(f.root,'本地图标.ico');
  await fs.writeFile(file,Buffer.from(ico('flower'),'base64'));
  const input={kind:'icon',data:await fs.readFile(file,'base64')};
  const {key}=await importGiftImage(f.store,input);
  await fs.unlink(file);
  assert.equal((await importGiftImage(f.store,input)).key,key);
  assert.equal(f.store.get('SELECT count(*) n FROM gift_images').n,1);
  // The Windows runtime decodes WebP but ships no WebP encoder.
  const webp='UklGRlQAAABXRUJQVlA4IEgAAACwAwCdASo8ACQAPpFIoEwlpCMiIqgAsBIJZwDTUoAAFR+9CbTFAAD+7tPf/4DdfFtMv/9zgf9zgf9zgfxtQQfvYdrhmPRsAAA=';
  const jpeg=execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color=red:s=60x36','-frames:v','1','-c:v','mjpeg','-f','image2pipe','pipe:1']).toString('base64');
  for(const data of [jpeg,webp]){
    const decoded=giftImage(f.store,(await importGiftImage(f.store,{kind:'background',data})).key);
    assert.deepEqual([decoded.readUInt32BE(16),decoded.readUInt32BE(20)],[60,36]);
    await assert.rejects(importGiftImage(f.store,{kind:'icon',data}));
  }
  for(const data of [builtin('flower'),'aW52YWxpZA==',input.data.slice(0,64),input.data+'A'.repeat(3100000)])
    await assert.rejects(importGiftImage(f.store,{kind:'icon',data}));
  const oversized=Buffer.alloc(2*1024*1024+1);
  Buffer.from(input.data,'base64').copy(oversized);
  await assert.rejects(importGiftImage(f.store,{kind:'icon',data:oversized.toString('base64')}),/2 MB/);
  const large=execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color=red:s=1920x1080','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1']);
  const scaled=await importGiftImage(f.store,{kind:'background',data:large.toString('base64')});
  const png=giftImage(f.store,scaled.key);
  assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[960,540]);
  const gift={...officialGifts[0],icon:'https://i0.hdslb.com/official.png'};
  const id=giftIconKey(gift.icon);
  f.store.run('INSERT INTO gift_icons VALUES(?,?,?)',id,Buffer.from(builtin('box'),'base64'),Date.now());
  saveAppearance(f.store,{icons:{[giftKey(gift)]:{name:gift.name,art:key}},background:''});
  f.store.run('UPDATE gift_images SET updated=0');
  f.reopen();
  assert.equal(f.store.get('SELECT count(*) n FROM gift_images').n,1);
  assert.ok(giftImage(f.store,key));
  const job={giftStyle:{}};
  await freezeGiftArt(f.store,job,[{...gift}],savedAppearance(f.store));
  assert.ok(job.giftIcons[key]);assert.ok(!job.giftIcons[id]);
  f.store.run('UPDATE gift_images SET png=? WHERE key=?',Buffer.from('bad'),key);
  assert.equal(giftImage(f.store,key),null);
  await freezeGiftArt(f.store,job,[{...gift}],savedAppearance(f.store));
  assert.equal(job.giftIcons[id],builtin('box'));
  saveAppearance(f.store,emptyAppearance());
  assert.ok(f.store.get('SELECT key FROM gift_icons WHERE key=?',id));
});

test('independent SC tiers persist, only used artwork freezes, and ASS honors each color',async t=>{
  const f=await fixture(t);
  const {key}=await importGiftImage(f.store,{kind:'background',data:builtin('bay')});
  const tiers={30:{nickname:'#112233',price:'#445566',body:'#778899',background:key,frame:{zoom:160,x:20,y:80}},
    50:{body:'#fedcba'},100:{background:'honey'}};
  for(const invalid of [{31:{}},{30:{body:'red'}},{30:{background:'rocket'}},{30:{background:'sea',frame:{zoom:0,x:0,y:0}}}])
    assert.throws(()=>saveAppearance(f.store,{...emptyAppearance(),tiers:invalid}));
  saveAppearance(f.store,{...emptyAppearance(),tiers});
  f.store.run('UPDATE gift_images SET updated=0');
  f.reopen();
  assert.deepEqual(savedAppearance(f.store).tiers,tiers);
  assert.ok(giftImage(f.store,key));
  const gifts=[null,29.9,30,49.99,50,99,100,500,1000,2000,10000].map((totalPrice,id)=>({
    platform:'bilibili',type:'sc',id,time:.1,user:`user${id}`,text:`body${id}`,totalPrice,
  }));
  assert.deepEqual(gifts.map(g=>superChatTier(g).minimum),[0,0,30,30,50,50,100,500,1000,2000,2000]);
  assert.equal(superChatTier({platform:'douyin',totalPrice:500}).minimum,50);
  const job={gifts:[gifts[3],gifts[4]],giftStyle:{...DEFAULT_GIFT_STYLE,outlineSuperChats:true}};
  await freezeGiftArt(f.store,job,[],savedAppearance(f.store));
  assert.deepEqual(Object.keys(job.giftIcons),[key]);
  assert.deepEqual(job.giftStyle.tiers,{30:tiers[30],50:tiers[50]});
  const ass=giftSubtitles(giftTimeline(job.gifts,1920,1080,job.giftStyle),1920,1080,job.giftStyle);
  for(const [color,text] of [['332211','user3'],['665544','¥49.99'],['998877','body3'],['badcfe','body4']])
    assert.ok(ass.split('\n').some(line=>line.includes(`\\1c&H${color}&`)&&line.endsWith(text)),text);
  saveAppearance(f.store,{...emptyAppearance(),tiers:{50:tiers[50]}});
  assert.deepEqual(savedAppearance(f.store).tiers,{50:tiers[50]});
  assert.equal(job.giftStyle.tiers[30].background,key);
});

test('SC framing adapts to the card and rejects unsafe positions and zoom values',async t=>{
  const {store}=await fixture(t);
  const centered=backgroundFrame(400,100,800,400);
  assert.equal(centered.y.offset,-50);
  const small=backgroundFrame(400,100,800,400,{zoom:50,x:75,y:50});
  assert.equal(small.x.pad,150);
  const large=backgroundFrame(400,100,800,400,{zoom:200,x:100,y:0});
  assert.equal(large.x.start,400);assert.equal(large.y.start,0);
  for(const frame of [{zoom:49,x:0,y:0},{zoom:301,x:50,y:50},{zoom:120,x:-1,y:0},{zoom:100,x:0,y:'50'}]){
    assert.throws(()=>saveAppearance(store,{icons:{},background:'sky',frame}));
  }
});

test('real FFmpeg freezes local SC and gift art before reset for full dual and clip exports',async t=>{
  const f=await fixture(t),{root,store}=f,video=path.join(root,'fixture.flv');
  execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color=c=0x192838:size=1280x720:rate=15','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','3','-c:v','libx264','-preset','ultrafast','-g','15','-c:a','aac','-f','flv',video]);
  const session=store.createSession({status:'finished',title:'appearance'});
  const source=store.addSource(session.id,video,0,'2026-10-30T00:00:00Z',true),ingest=new Ingestor(store);
  for(let i=0;i<12;i++)await ingest.tick();
  const media=f.media=new Media(store,{ffmpeg,ffprobe,exportAcceleration:'software'});
  const gift=giftFromXml('gift',{ts:.1,user:'南风',giftname:'啤酒',platform:'douyin',giftid:4,giftcount:10},source,1);
  saveGift(store,gift);
  saveGift(store,giftFromXml('guard',{ts:.35,user:'木木',level:3},source,2));
  saveGift(store,giftFromXml('sc',{ts:.5,user:'浅蓝',price:30},source,3,'今天的配色真好看！'));
  saveGift(store,giftFromXml('sc',{ts:.75,user:'山海听风',price:100},source,4,'错过了开头，能再演示一次刚才的操作吗？谢谢分享，直播辛苦啦！'));
  const {key}=await importGiftImage(store,{kind:'icon',data:ico('rocket')});
  const {key:background}=await importGiftImage(store,{kind:'background',data:builtin('dusk')});
  const appearance={icons:{[giftKey(gift)]:{art:key,name:gift.name},'bilibili:guard:name:舰长':{name:'舰长',art:'governor'}},background};
  const enlarged={zoom:145,x:85,y:35},reduced={zoom:75,x:0,y:55};
  saveAppearance(store,{...appearance,frame:enlarged});
  const run=media.work.bind(media);media.work=()=>{};
  const enqueue=async options=>{
    const result=await media.enqueue(session.id,{...options,giftsEnabled:true,superChatEnabled:true,exportDirectory:path.join(root,'out')});
    return result.id||result.jobs[0].id;
  };
  store.setting('gift-style',{...DEFAULT_GIFT_STYLE,export:true,scExport:true});
  const prepared=await media.prepareNext(session.id);
  assert.ok(prepared.done&&prepared.preparedSeconds>2.9);
  const full=await enqueue({scope:'full',mode:'dual'});
  const tiers={30:{background:'plum',nickname:'#ffcc55',price:'#55ffcc',body:'#ffeecc'},100:{background,frame:reduced}};
  saveAppearance(store,{...appearance,background:'',tiers});
  const clip=await enqueue({scope:'clips',ranges:[{start:1,end:2.5}],mode:'danmaku'});
  saveAppearance(store,emptyAppearance());
  store.run('DELETE FROM gift_images');
  media.work=run;await run();
  const output=id=>{
    const row=store.get('SELECT * FROM jobs WHERE id=?',id);
    assert.equal(row.status,'done',row.error);
    const job=JSON.parse(row.data);
    if(id===full){
      assert.deepEqual(job.giftStyle.backgroundFrame,enlarged);
      assert.equal(job.renderedVideoSeconds,0,'frozen background and custom icons must use the verified cache');
    }
    else assert.deepEqual(job.giftStyle.tiers,tiers);
    for(const k of [key,background,'governor'])assert.ok(job.giftIcons[k]);
    return [row.file,job.output?.danmakuFile];
  };
  const [clean,baked]=output(full),[part]=output(clip);
  const frame=(file,time)=>execFileSync(ffmpeg,['-v','error','-ss',time,'-i',file,'-frames:v','1','-vf','crop=344:284:936:436','-pix_fmt','rgb24','-f','rawvideo','pipe:1']);
  const plain=frame(clean,'1.5');
  assert.ok(plain.every(channel=>channel<80));
  for(const pixels of [frame(baked,'1.5'),frame(part,'0.5')]){
    let purple=0,white=0,orange=0;
    for(let i=0;i<pixels.length;i+=3){
      const r=pixels[i],g=pixels[i+1],b=pixels[i+2];
      if(r>40&&r>g*1.25&&b>r*1.2)purple++;
      if(r>190&&g>190&&b>190&&i<344*190*3)white++;
      if(r>160&&r>g*1.25&&g>b*1.3)orange++;
    }
    assert.ok(purple>4000&&white>250&&orange>20,JSON.stringify({purple,white,orange}));
  }
  if(process.env.GIFT_TEST_OUTPUT){
    const dir=process.env.GIFT_TEST_OUTPUT;
    await fs.mkdir(dir,{recursive:true});
    await fs.copyFile(baked,path.join(dir,'danmaku.mp4'));
    await fs.copyFile(clean,path.join(dir,'clean.mp4'));
    execFileSync(ffmpeg,['-v','error','-ss','1.5','-i',baked,'-frames:v','1','-vf','crop=344:292:936:428','-y',path.join(dir,'frame.png')]);
  }
});
