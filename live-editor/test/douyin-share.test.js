import test from 'node:test';
import assert from 'node:assert/strict';
import {DouyinResolver,douyinStreamCandidates,resolveDouyinLink} from '../server/douyin-room.js';

// Reduced from a mobile reflow response observed on 2026-10-25. IDs are
// synthetic; stream URLs, visitor identifiers and profile fields are omitted.
const roomId='7700000000000000123',webRid='123456789012';
const reflow='https://webcast.amemv.com/douyin/webcast/reflow/'+roomId;
const node=(overrides={})=>['$','$L7',null,{hasError:false,id:roomId,data:{room:{idStr:roomId,owner:{webRid,ownRoom:{roomIdsStr:[roomId]}}}},...overrides}];
const script=value=>'<script >self.__rsc_f.push('+JSON.stringify([1,value])+')</script>';
const page=value=>script('5:'+JSON.stringify(value)+'\n');

test('mobile share text resolves only the requested reflow room, preserving distinct webcast and web IDs',async()=>{
 const seen=[],target=node(),record='5:'+JSON.stringify(target)+'\n';
 const request=async url=>{seen.push(String(url));return seen.length===1?new Response(null,{status:302,headers:{location:reflow+'?utm_source=copy'}}):new Response(script('0:["$","$L1",null,{"params":{"id":"'+roomId+'"}}]\n8:T2,')+script('{}')+script(record.slice(0,70))+script(record.slice(70)));};
 const result=await resolveDouyinLink('正在直播！ https://v.douyin.com/example/ 5@9.com :4pm',{request});
 assert.equal(result.key,'douyin:'+webRid);assert.equal(result.url,'https://live.douyin.com/'+webRid);assert.equal(seen.length,2);
});

test('mobile room parser rejects recommendations, conflicting identities and executable script lookalikes',async()=>{
 const wrongRoom=node({id:'7700000000000000999'}),wrongPayload=node();wrongPayload[3].data.room.idStr='7700000000000000999';
 const noOwnerRoom=node();noOwnerRoom[3].data.room.owner.ownRoom.roomIdsStr=['7700000000000000999'];
 const conflicting=node();conflicting[3].data.room.owner.webRid='987654321012';
 for(const html of [page(wrongRoom),page(wrongPayload),page(noOwnerRoom),page(node({hasError:true})),page(node())+page(conflicting),
  '<script>self.__rsc_f.push((()=>{throw Error("must not execute")})())</script>',
  'recommendation https://live.douyin.com/123456789012']){
  await assert.rejects(resolveDouyinLink(reflow,{request:async()=>new Response(html)}),/未找到/);
 }
 await assert.rejects(resolveDouyinLink('https://www.douyin.com/recommend',{request:async()=>new Response(page(node()))}),/未找到/);
});

const ownerId='190000000001',now=1796230257000;
const legacyFlv='https://stream.douyincdn.com/voice-room.flv';
function radioNode(){
  const result=node(),r=result[3].data.room;
  Object.assign(r,{status:2,liveTypeAudio:true,lastPingTime:now/1000-45,finishTime:now/1000-45,
    title:'测试电台',streamUrl:{flvPullUrl:{FULL_HD1:legacyFlv}}});
  Object.assign(r.owner,{idStr:ownerId,nickname:'测试主播',avatarMedium:{urlList:['https://img.douyinpic.com/user.jpeg']}});
  return result;
}
function radioFixture({shared=radioNode(),deskRooms=[],deskOwner=ownerId,shareStatus=200}={}){
  const shareCalls=[];
  const request=async (url,opts)=>{
    const path=new URL(url).pathname;
    if(path==='/')return new Response('guest',{headers:{'set-cookie':'ttwid=synthetic'}});
    if(path==='/webcast/room/web/enter/')return Response.json({status_code:0,data:{user:{id_str:deskOwner,nickname:'测试主播'},data:deskRooms}});
    assert.equal(String(url),reflow);
    assert.equal(opts.headers.Cookie,undefined);
    shareCalls.push(opts);
    return new Response(page(shared),{status:shareStatus});
  };
  const resolver=new DouyinResolver({now:()=>now,request});
  return {room:()=>resolver.room(webRid,{radioShare:{roomId,ownerId}}),shareCalls};
}
test('公开分享只保存经核对的电台场次及主播编号；桌面未列出该场时重新请求官方分享页',async()=>{
  const descriptor=await resolveDouyinLink(reflow,{request:async()=>new Response(page(radioNode()))});
  assert.deepEqual(descriptor.radioShare,{roomId,ownerId});
  assert.equal(JSON.stringify(descriptor).includes('voice-room'),false);
  const f=radioFixture(),r=await f.room();
  assert.deepEqual([r.roomId,r.webRid,r.ownerId,r.name,r.streaming,r.radio],[roomId,webRid,ownerId,'测试主播',true,true]);
  assert.equal(r.avatarUrl,'https://img.douyinpic.com/user.jpeg');
  assert.deepEqual([r.stream.protocol,r.stream.url,r.stream.radio,r.stream.audioOnly],['flv',legacyFlv,true,undefined]);
  assert.equal(f.shareCalls[0].cache,'no-store');assert.equal(f.shareCalls[0].redirect,'error');
  await f.room();assert.equal(f.shareCalls.length,2);
});
test('旧电台分享不能把下播、过期、回放、其他场次或其他主播变成正在直播',async()=>{
  for(const change of [
    r=>{r.lastPingTime-=181;},r=>{r.lastPingTime+=600;},r=>{delete r.lastPingTime;},
    r=>{r.status=4;},r=>{r.isReplay=true;},r=>{r.streamCloseTime=now/1000;},
    r=>{r.liveTypeAudio=false;},r=>{r.idStr='7001';},r=>{r.owner.ownRoom.roomIdsStr=[];},
    r=>{r.owner.webRid='99';},r=>{r.owner.idStr='88';},r=>{r.mosaicStatus=1;},
  ]){
    const shared=radioNode();change(shared[3].data.room);
    const result=await radioFixture({shared}).room();
    assert.equal(result.streaming,false);assert.equal(result.stream,null);
  }
  for(const status of [404,410])assert.equal((await radioFixture({shareStatus:status}).room()).streaming,false);
  const mismatch=radioFixture({deskOwner:'221'});assert.equal((await mismatch.room()).streaming,false);assert.equal(mismatch.shareCalls.length,0);
});
test('桌面已返回场次时使用桌面原流，明确下播不再启用分享，下一场不继承电台',async()=>{
  const desk={id_str:roomId,status:2,owner:{id_str:ownerId},stream_url:{flv_pull_url:{FULL_HD1:'https://stream.douyincdn.com/desktop.flv'}}};
  const f=radioFixture({deskRooms:[desk]});
  let result=await f.room();assert.equal(result.radio,true);assert.equal(result.stream.url,desk.stream_url.flv_pull_url.FULL_HD1);
  desk.id_str='7700000000000000144';result=await f.room();assert.equal(result.radio,undefined);
  desk.id_str=roomId;desk.status=4;result=await f.room();assert.equal(result.streaming,false);
  assert.equal(f.shareCalls.length,0);
});
test('桌面同场电台缺少媒体时可取得分享流，明确非电台及其他场次不使用分享流',async()=>{
  const desk={id_str:roomId,owner:{id_str:ownerId},status:2};
  const f=radioFixture({deskRooms:[desk]});
  assert.equal((await f.room()).stream.url,legacyFlv);
  desk.live_type_audio=false;assert.equal((await f.room()).stream,null);
  desk.id_str='9999';desk.live_type_audio=true;assert.equal((await f.room()).stream,null);
  assert.equal(f.shareCalls.length,1);
});
test('已明确结束的旧场次在连续离线轮询中只重新核对一次分享页',async()=>{
  const shared=radioNode();shared[3].data.room.status=4;
  const f=radioFixture({shared});
  for(let i=0;i<3;i++)assert.equal((await f.room()).streaming,false);
  assert.equal(f.shareCalls.length,1);
});
test('只有电台允许明确的纯音频流；可用的完整画面仍优先于纯音频 FLV',()=>{
  const media={hls_pull_url_map:{FULL_HD1:'https://stream.douyincdn.com/av.m3u8'},flv_pull_url:{AO:legacyFlv}};
  const radio=douyinStreamCandidates(media,{radio:true});
  assert.deepEqual(radio.map(c=>[c.protocol,c.audioOnly,c.radio]),[['hls',undefined,true],['flv',true,true]]);
  assert.equal(douyinStreamCandidates(media).length,1);
});
