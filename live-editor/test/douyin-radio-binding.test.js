import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {DouyinResolver} from '../server/douyin-room.js';
import {FLV_HEADER} from '../server/ingest.js';
import {MultiPlatformRecorder} from '../server/multi-platform-recorder.js';
import {Store} from '../server/store.js';
import {flvTag} from './helpers/source-stream-fixture.js';

const webRid='123456789012', ownerId='9007199254740993555', roomId='7700000000000000123';
const radioShare={roomId,ownerId};
const shareUrl='https://v.douyin.com/example-radio/';
const reflow='https://webcast.amemv.com/douyin/webcast/reflow/'+roomId;
const transport=Buffer.concat([FLV_HEADER,flvTag(9,0,24,{header:true}),flvTag(8,0,8,{header:true}),
  flvTag(9,0,24,{key:true}),flvTag(8,20,8),flvTag(9,1000,24,{key:true})]);
async function waitForRecording(core,id) {
  for(let n=0;n<200&&!core.entries.get(id)?.recording;n++)await delay(5);
  const room=core.entries.get(id);
  assert.equal(room?.recording,true);
  return room;
}

async function fixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-radio-binding-'));
  const f={root,epoch:1,pulls:[],lookups:[],owner:ownerId,pages:new Map([[roomId,{webRid,ownerId,status:2}]]),desktop:new Map(),rosters:new Map()};
  const request=async input=>{
    const url=new URL(input);
    if (url.href===shareUrl) return Response.redirect(reflow+'?tracking=original-share',302);
    if (url.hostname==='webcast.amemv.com'&&url.pathname.startsWith('/douyin/webcast/reflow/')) {
      const id=url.pathname.split('/').at(-1),page=f.pages.get(id);
      assert.ok(page,'unexpected reflow room: '+id);
      const data={idStr:id,status:page.status,liveTypeAudio:true,lastPingTime:Math.floor(Date.now()/1000),
        owner:{webRid:page.webRid,idStr:page.ownerId,nickname:'电台测试',ownRoom:{roomIdsStr:[id]}},
        streamUrl:{flvPullUrl:{FULL_HD1:'https://test.douyincdn.com/radio.flv?room='+id+'&signature=fixture-'+f.epoch}}};
      const model=['$','$L7',null,{hasError:false,id,data:{room:data}}];
      return new Response('<script>self.__rsc_f.push('+JSON.stringify([1,'5:'+JSON.stringify(model)+'\n'])+')</script>');
    }
    if (url.hostname==='live.douyin.com'&&url.pathname==='/webcast/room/web/enter/') {
      const rid=url.searchParams.get('web_rid');
      const uid=rid===webRid?f.owner:[...f.pages.values()].find(page=>page.webRid===rid)?.ownerId;
      assert.ok(uid,'unexpected desktop room: '+rid);
      const entry=f.desktop.get(rid);
      return Response.json({status_code:0,data:{data:entry?[entry]:[],user:{id_str:uid,nickname:'桌面离线占位'}}});
    }
    if (url.hostname==='live.douyin.com'&&url.pathname==='/webcast/distribution/check_user_live_status/') {
      return Response.json({status_code:0,data:[{user_live:f.candidate?
        [{user_id_str:ownerId,live_status:2,room_id_str:f.candidate}]:[]}]});
    }
    if(url.hostname==='live.douyin.com'&&url.pathname==='/webcast/linkmic_audience/list/v2/'){
      return Response.json(f.rosters.get(url.searchParams.get('room_id'))??{status_code:0,data:{}});
    }
    if (url.hostname==='test.douyincdn.com'&&url.pathname==='/radio.flv') {
      f.pulls.push(url.href);
      return new Response(new ReadableStream({start(controller){controller.enqueue(transport);}}));
    }
    throw Error('Unexpected test request: '+url.origin+url.pathname);
  };
  function open(){
    f.store=new Store(root);
    const resolver=new DouyinResolver({request,credentials:{get:()=>'ttwid=fixture-cookie'}});
    const lookup=resolver.room.bind(resolver);
    resolver.room=(id,options)=>{f.lookups.push({id,share:options?.radioShare});return lookup(id,options);};
    f.rec=new MultiPlatformRecorder(f.store,{bilibiliResolver:{room:async()=>null},
      douyin:{request,resolver,chat:{start(){},async stop(){},async close(){}}}});
    f.platform=f.rec.douyin;
  }
  async function close(){await f.rec.close();f.store.close();}
  f.reopen=async()=>{await close();open();};
  f.verifySaved=()=>{
    const saved=f.store.all('SELECT value FROM settings').map(row=>row.value).join('\n');
    assert.doesNotMatch(saved,/signature=|fixture-cookie|tracking=|https:\/\/test\.douyincdn\.com/);
  };
  open();
  t.after(async()=>{await close();await fs.rm(root,{recursive:true,force:true});});
  return f;
}

test('电台分享经统一主播入口绑定，原房间的重复添加、重启与录制中刷新均重新解析',async t=>{
  const f=await fixture(t);
  const first=await f.rec.addAnchor({url:'打开抖音 '+shareUrl+' 看直播'});
  assert.equal(first.key,'douyin-user:'+ownerId);
  assert.deepEqual(f.store.setting('douyin-follow-users')[0].radioShare,radioShare);
  await f.rec.addAnchor({url:'https://live.douyin.com/'+webRid});
  await f.rec.addAnchor({url:webRid});
  assert.equal(f.rec.anchors.length,1);
  assert.ok(f.lookups.length>=4);
  assert.ok(f.lookups.every(row=>row.id===webRid&&row.share?.roomId===roomId));
  f.verifySaved();

  f.epoch++;
  await f.reopen();
  f.lookups.length=0;
  f.platform.core.started=true;
  f.platform.following.started=true;
  await f.platform.following.poll(true);
  await waitForRecording(f.platform.core,webRid);
  assert.equal(f.pulls.length,1);
  assert.match(f.pulls[0],/signature=fixture-2$/);
  await f.platform.core.poll(true);
  assert.equal(f.lookups.length,2);
  assert.ok(f.lookups.every(row=>row.id===webRid&&row.share?.ownerId===ownerId&&row.share?.roomId===roomId));
  assert.equal(f.pulls.length,1);
  f.verifySaved();
  await f.rec.anchorAction(first.key,'stop');
  const source=f.store.get('SELECT path,closed FROM sources');
  assert.equal(source.closed,1);
  assert.ok((await fs.stat(source.path)).size>=transport.length);
});

test('传统房间从普通链接补绑分享，重开后仍能识别电台；主播换 Web 房间时清掉旧分享',async t=>{
  const f=await fixture(t);
  const ordinary=await f.rec.addRoom({url:'https://live.douyin.com/'+webRid,autoRecord:false});
  assert.equal(ordinary.streaming,false);
  assert.equal(f.store.setting('douyin-rooms')[0].radioShare,undefined);
  const updated=await f.rec.addRoom({url:shareUrl,autoRecord:false});
  assert.equal(updated.streaming,true);
  assert.deepEqual(f.store.setting('douyin-rooms')[0].radioShare,radioShare);
  f.verifySaved();
  await f.reopen();
  f.platform.core.started=true;
  await f.platform.core.poll(true);
  assert.deepEqual(f.store.setting('douyin-follow-users')[0].radioShare,radioShare);
  assert.equal(f.store.setting('douyin-follow-users')[0].enabled,false);
  assert.equal(f.pulls.length,0);
  const target=f.platform.following.register({uid:ownerId,ownWebRid:'987654321',name:'另一个房间'});
  assert.equal(target.radioShare,undefined);
  assert.equal(f.store.setting('douyin-follow-users')[0].radioShare,undefined);
  assert.equal(f.platform.following.radioShareForRoom('987654321'),undefined);
});

test('显式分享与桌面核验的主播不一致时，两种绑定入口都不登记',async t=>{
  const f=await fixture(t);
  f.owner='7654321';
  await assert.rejects(f.rec.addAnchor({url:shareUrl}),/不一致/);
  await assert.rejects(f.rec.addRoom({url:shareUrl}),/不一致/);
  assert.deepEqual(f.rec.anchors,[]);
  assert.deepEqual(f.rec.rooms,[]);
  assert.deepEqual(f.pulls,[]);
});

test('普通房间在旧查询尚未返回时补绑电台分享，迟到的离线答复不覆盖新绑定',async t=>{
  const f=await fixture(t),core=f.platform.core;
  await f.rec.addRoom({url:'https://live.douyin.com/'+webRid,autoRecord:false});
  const resolver=core.resolver,original=resolver.room.bind(resolver);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  t.mock.method(resolver,'room',async(id,options)=>{
    const result=await original(id,options);
    if(!options.radioShare){entered.resolve();await release.promise;}
    return result;
  });
  core.started=true;
  const stale=core.poll(true);
  try {
    await entered.promise;
    assert.equal((await f.rec.addRoom({url:shareUrl,autoRecord:false})).streaming,true);
  } finally { release.resolve(); }
  await stale;
  assert.deepEqual(f.store.setting('douyin-rooms')[0].radioShare,radioShare);
  assert.equal(core.rooms[0].streaming,true);
  assert.equal(core.rooms[0].recordingEnabled,false);
});

test('本人切到官方状态接口确认的新电台场次后录入新原片，嘉宾和未知场次保持本人绑定',async t=>{
  const f=await fixture(t);
  const newer={roomId:'7700000000000000987',webRid:'987654321098',ownerId};
  const guest={roomId:'7700000000000000888',webRid:'888888888888',ownerId:'888'};
  await f.rec.addAnchor({url:shareUrl});
  f.platform.core.started=true;
  f.platform.following.started=true;
  await f.platform.following.poll(true);
  const old=await waitForRecording(f.platform.core,webRid);
  const oldSource=old.sourceId;
  f.pages.get(roomId).status=4;
  const persisted=()=>f.store.setting('douyin-follow-users')[0];
  await f.platform.following.poll(true); // No candidate from the status endpoint.
  assert.deepEqual(persisted().radioShare,radioShare);
  assert.equal(f.pulls.length,1);

  f.pages.set(guest.roomId,{...guest,status:2});
  f.rosters.set(guest.roomId,hostRoster(guest,[ownerId]));
  f.candidate=guest.roomId;
  await f.platform.following.poll(true);
  await waitForRecording(f.platform.core,guest.webRid);
  assert.equal(f.rec.anchors[0].kind,'guest');
  assert.deepEqual(persisted().radioShare,radioShare);
  assert.equal(persisted().ownWebRid,webRid);
  assert.deepEqual(f.lookups.findLast(row=>row.id===guest.webRid).share,{roomId:guest.roomId,ownerId:guest.ownerId});
  await f.platform.core.poll(true);
  assert.equal(f.platform.core.entries.get(guest.webRid).recording,true);

  f.pages.set(newer.roomId,{...newer,status:2});
  f.candidate=newer.roomId;
  await f.platform.following.poll(true);
  await waitForRecording(f.platform.core,newer.webRid);
  const previous=f.store.get('SELECT path,closed FROM sources WHERE id=?',oldSource);
  assert.equal(previous.closed,1);
  assert.ok((await fs.stat(previous.path)).size>=transport.length);
  assert.deepEqual(persisted().radioShare,{roomId:newer.roomId,ownerId});
  assert.equal(persisted().ownWebRid,newer.webRid);
  assert.deepEqual(f.pulls.map(url=>new URL(url).searchParams.get('room')),[roomId,guest.roomId,newer.roomId]);
  f.verifySaved();
  await f.reopen();
  f.lookups.length=0;
  f.platform.following.started=true;
  await f.platform.following.poll(true);
  assert.deepEqual(f.lookups,[{id:newer.webRid,share:{roomId:newer.roomId,ownerId}}]);
});

function hostRoster(host,guests){
  const user=[host.ownerId,...guests].map((id,position)=>({
    user_position:position,role_type:position===0?1:2,link_status:2,link_type:2,
    linkmic_id_str:'link_'+id,user:{id_str:id,nickname:'相同昵称'},
  }));
  return {status_code:0,data:{room_id:host.roomId,has_more:false,total_count:user.length,locked_positions:[],
    linker_base_info:{scene:5,ui_layout:27,MaxMemberCount:9},
    positions:Array.from({length:9},(_,position)=>({position,client_ui_position:position,status:0,position_type:0,is_masked:false,hide_status:0})),user}};
}

test('只在分享页开播的嘉宾房必须经同场完整 v2 名单核验；连续离席收尾，受限房主不能重新跟录',async t=>{
  const f=await fixture(t),host={roomId:'7700000000000000222',webRid:'22222222',ownerId:'200002'};
  f.pages.get(roomId).status=4;
  f.pages.set(host.roomId,{...host,status:2});
  f.candidate=host.roomId;
  await f.rec.addAnchor({url:shareUrl});
  const follow=f.platform.following,core=f.platform.core;
  let now=Date.now();follow.now=()=>now;follow.started=true;core.started=true;
  const tick=async()=>{now+=16000;await follow.poll(true);};
  const absent=hostRoster(host,['8877']),valid=hostRoster(host,[ownerId]);
  for(const result of [absent,{status_code:0,data:{}},
    {...valid,data:{...valid.data,room_id:'7700000000000000200'}},
    {...valid,data:{...valid.data,has_more:true}},
    hostRoster({...host,ownerId:'9999'},[ownerId])
  ]){
    f.rosters.set(host.roomId,result);await tick();
    assert.equal(f.pulls.length,0);assert.equal(follow.targets.get(ownerId).active,undefined);
  }
  f.rosters.set(host.roomId,valid);await tick();const room=await waitForRecording(core,host.webRid);
  const sourceId=room.sourceId;
  assert.equal(follow.targets.get(ownerId).active.kind,'guest');
  assert.deepEqual(f.store.setting('douyin-follow-users')[0].radioShare,radioShare);
  assert.equal(f.store.setting('douyin-follow-users')[0].ownWebRid,webRid);
  assert.ok(!(f.store.setting('douyin-rooms')??[]).some(r=>r.webRid===host.webRid));
  f.rosters.delete(host.roomId);await tick();await tick();
  assert.equal(room.recording,true); // Missing/partial information cannot confirm departure.
  f.rosters.set(host.roomId,absent);await tick();assert.equal(room.recording,true);
  await tick();assert.equal(follow.targets.get(ownerId).active,null);
  assert.equal(f.store.get('SELECT closed FROM sources WHERE id=?',sourceId).closed,1);
  core.policy={hasRules:()=>true,blocked:(_platform,uid)=>uid===host.ownerId,removeIfBlocked:async()=>false};
  f.rosters.set(host.roomId,valid);await tick();
  assert.equal(f.pulls.length,1);assert.equal(follow.targets.get(ownerId).active,null);
  assert.match(follow.targets.get(ownerId).state,/规则限制/);
  f.verifySaved();
});
