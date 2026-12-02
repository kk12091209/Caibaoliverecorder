import test from 'node:test';
import assert from 'node:assert/strict';
import {DouyinResolver} from '../server/douyin-room.js';
import {linkmicSei} from '../server/linkmic-sei.js';
import {seiTag} from './helpers/linkmic-sei.js';

const roomId='12345678901234567890',anchorId='101',guestId='11456789012345678901';
const avatar='https://p3.douyinpic.com/fixture.jpeg';
function user(position,id,muted) {
  return {user_position:position,linkmic_id_str:'mic_'+id,user:{id_str:id,nickname:'用户'+position,avatar_thumb:{url_list:[avatar]}},
    link_status:2,link_type:2,role_type:id===anchorId?1:2,silence_status:muted};
}
function roster(members=[user(6,guestId,1),user(0,anchorId,0)]) {
  return {status_code:0,data:{room_id:roomId,has_more:false,total_count:members.length,locked_positions:[],
    linker_base_info:{scene:5,ui_layout:27,MaxMemberCount:9},
    positions:Array.from({length:9},(_,position)=>({position,client_ui_position:position,status:0,position_type:0,is_masked:false,hide_status:0})),
    user:members}};
}
function resolver(result) {
  const calls=[];
  const r=new DouyinResolver({request:async(input,options)=>{
    calls.push(new URL(input));assert.equal(options.redirect,'error');
    if(result instanceof Error)throw result;
    return new Response(JSON.stringify(result));
  }});
  r.visitor={cookie:'ttwid=fixture',expires:Date.now()+60000};
  return {load:()=>r.radioRoster({roomId,anchorId}),calls};
}
function grid(position,linkId,speaking) {return {p:position,uid_str:linkId,type:2,talk:speaking,visible:null};}
function frame(grids,extra={}) {
  const app={ver:3,ui_layout:27,interactive_scene:5,sub_scene:5,canvas:{width:360,height:640,background:'#303342'},
    channel_id:roomId,grids,...extra};
  return linkmicSei(seiTag({app_data:JSON.stringify(app)},100))[0];
}

test('电台同场名单保留真实位置、64位身份与明确静音，只请求一次 v2',async()=>{
  const {load,calls}=resolver(roster());
  assert.deepEqual(await load(),{channel:roomId,seatCount:8,participants:[
    {position:0,id:anchorId,linkId:'mic_'+anchorId,name:'用户0',avatarUrl:avatar,owner:true,host:true,muted:false},
    {position:6,id:guestId,linkId:'mic_'+guestId,name:'用户6',avatarUrl:avatar,muted:true}]});
  assert.equal(calls.length,1);assert.equal(calls[0].pathname,'/webcast/linkmic_audience/list/v2/');
  assert.equal(calls[0].searchParams.get('room_id'),roomId);assert.equal(calls[0].searchParams.get('anchor_id'),anchorId);
});

test('主位不推断房主身份，未知静音状态不作开关判断，不保留非官方头像',async()=>{
  const guest=user(0,guestId,2);guest.user.avatar_thumb.url_list=['https://other.invalid/file'];
  const state=await resolver(roster([guest])).load();
  assert.deepEqual(state.participants,[{position:0,id:guestId,linkId:'mic_'+guestId,name:'用户0',avatarUrl:'',host:true}]);
  assert.deepEqual((await resolver(roster([])).load()).participants,[]);
});

test('错场、错误房主、视频布局、重复麦位/人、片段名单和查询失败均不宣称清空麦位',async()=>{
  for(const change of [
    d=>{d.room_id='99';},d=>{d.linker_base_info.scene=20;},d=>{d.linker_base_info.ui_layout=7;},
    d=>{d.user[0].role_type=1;},d=>{d.user[0].user_position=0;},d=>{d.user[0].user.id_str=anchorId;},
    d=>{d.user[0].linkmic_id_str=d.user[1].linkmic_id_str;},d=>{d.user[0].link_type=1;},
    d=>{d.positions.pop();},d=>{d.positions[6].position=0;},d=>{d.has_more=true;},d=>{d.total_count++;},
    d=>{d.positions[2].is_masked=true;},d=>{d.positions[6].client_ui_position=1;},d=>{d.locked_positions=[2];},
  ]){
    const r=roster();change(r.data);assert.equal(await resolver(r).load(),null);
  }
  for(const failed of [{status_code:31001},{status_code:0,data:{}},new Error('timeout')]){
    const r=resolver(failed);assert.equal(await r.load(),null);assert.equal(r.calls.length,1);
  }
});

test('原片 SEI 按真实主位和客席序号解析，talk 是当前发声，空席来自未占用的位置',()=>{
  const state=frame([grid(7,'9_last',0),grid(0,'1_owner',1),grid(1,'2_guest',0),grid(6,'8_other',null)]);
  assert.equal(state.layout,'douyin-radio');assert.equal(state.channel,roomId);assert.equal(state.seatCount,8);
  assert.deepEqual(state.participants,[
    {position:0,linkId:'1_owner',audioOnly:true,host:true,speaking:true},
    {position:1,linkId:'2_guest',audioOnly:true,speaking:false},
    {position:6,linkId:'8_other',audioOnly:true},
    {position:7,linkId:'9_last',audioOnly:true,speaking:false},
  ]);
  assert.deepEqual(frame([]).participants,[]);
});

test('纯语音 SEI 模式严格匹配，视频、未知布局、隐藏或位置冲突不叠加虚拟席位',()=>{
  for(const grids of [[grid(9,'out',0)],[grid(0,'a',0),grid(0,'b',0)],[grid(0,'a',0),grid(2,'a',0)],
    [{...grid(0,'video',0),type:1}],[{...grid(0,'hidden',0),visible:0}],[{...grid(0,'custom',0),w:1,h:1}]]){
    assert.deepEqual(frame(grids),{platform:'douyin',participants:[]});
  }
  for(const override of [{ui_layout:26},{sub_scene:2},{interactive_scene:8},{hide_micseat:1},{canvas:{}},{show_player:true}])
    assert.deepEqual(frame([grid(0,'a',0)],override),{platform:'douyin',participants:[]});
});
