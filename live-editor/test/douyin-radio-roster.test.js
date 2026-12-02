import test from 'node:test';
import assert from 'node:assert/strict';
import {DouyinResolver} from '../server/douyin-room.js';
import {linkmicSei} from '../server/linkmic-sei.js';
import {mergeRadioTimeline} from '../server/radio-roster.js';
import {linkmicCards} from '../shared/linkmic-labels.js';
import {seiTag} from './helpers/linkmic-sei.js';

const roomId='12345678901234567890',anchorId='101',guestId='11456789012345678901';
const avatar='https://p3.douyinpic.com/fixture.jpeg';
function user(position,id,muted) {
  return {user_position:position,linkmic_id_str:'mic_'+id,user:{id_str:id,nickname:'用户'+position,avatar_thumb:{url_list:[avatar]}},
    link_status:2,link_type:2,role_type:id===anchorId?1:2,silence_status:muted};
}
function roster(members=[user(6,guestId,1),user(0,anchorId,0)],capacity=9,layoutId=27) {
  return {status_code:0,data:{room_id:roomId,has_more:false,total_count:members.length,locked_positions:[],
    linker_base_info:{scene:5,ui_layout:layoutId,MaxMemberCount:capacity},
    positions:Array.from({length:capacity},(_,position)=>({position,client_ui_position:position,status:0,position_type:0,is_masked:false,hide_status:0})),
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
  return {load:(layoutId,scene)=>r.radioRoster({roomId,anchorId,layoutId,scene}),calls};
}
function grid(position,linkId,speaking) {return {p:position,uid_str:linkId,type:2,talk:speaking,visible:null};}
function frame(grids,extra={}) {
  const app={ver:3,ui_layout:27,interactive_scene:5,sub_scene:5,canvas:{width:360,height:640,background:'#303342'},
    channel_id:roomId,grids,...extra};
  return linkmicSei(seiTag({app_data:JSON.stringify(app)},100))[0];
}

test('电台同场名单保留真实位置、64位身份与明确静音，只请求一次 v2',async()=>{
  const {load,calls}=resolver(roster());
  assert.deepEqual(await load(),{channel:roomId,layoutId:27,seatCount:8,participants:[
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
    d=>{d.positions[2].is_masked=true;},d=>{d.positions[6].client_ui_position=1;},
    d=>{d.locked_positions=[6];},d=>{d.locked_positions=[9];},
  ]){
    const r=roster();change(r.data);assert.equal(await resolver(r).load(),null);
  }
  for(const failed of [{status_code:31001},{status_code:0,data:{}},new Error('timeout')]){
    const r=resolver(failed);assert.equal(await r.load(),null);assert.equal(r.calls.length,1);
  }
});

test('9、10、30 麦位的空位加锁或解锁不影响房主与其他在麦人员',async()=>{
  for(const [capacity,layoutId,scene] of [[9,27,5],[10,26,5],[30,61,9]]){
    for(const members of [[user(0,anchorId,0)],[user(0,anchorId,0),user(1,guestId,1),user(2,'102',0)]]){
      const response=roster(members,capacity,layoutId);
      response.data.linker_base_info.scene=scene;
      const before=await resolver(response).load(layoutId,scene);
      assert.equal(before.participants.length,members.length);
      const position=capacity-1;
      response.data.locked_positions=[position];
      Object.assign(response.data.positions[position],{is_masked:true,status:1});
      const locked=await resolver(response).load(layoutId,scene);
      assert.deepEqual(locked,before);
      const grids=members.map(({user_position,linkmic_id_str})=>scene===9?
        {uid_str:linkmic_id_str,type:0,talk:1}:grid(user_position,linkmic_id_str,1));
      const encoded=frame(grids,{ui_layout:layoutId,interactive_scene:scene,sub_scene:scene,
        ...(scene===9?{event_params:{func_type:'chorus'}}:{})});
      const [late]=mergeRadioTimeline([{...encoded,time:13,end:15}],[
        {...before,time:0,end:12},{...locked,time:13,end:15},
      ],'s');
      assert.deepEqual(late.participants.map(person=>person.id),members.map(person=>person.user.id_str));
      response.data.locked_positions=[];
      Object.assign(response.data.positions[position],{is_masked:false,status:0});
      assert.deepEqual(await resolver(response).load(layoutId,scene),before);
    }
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
  for(const grids of [[grid(-1,'out',0)],[grid(0,'a',0),grid(0,'b',0)],[grid(0,'a',0),grid(2,'a',0)],
    [{...grid(0,'video',0),type:1}],[{...grid(0,'hidden',0),visible:0}],[{...grid(0,'custom',0),w:1,h:1}]]){
    assert.deepEqual(frame(grids),{platform:'douyin',participants:[]});
  }
  for(const override of [{ui_layout:0},{sub_scene:2},{interactive_scene:8},{hide_micseat:1},{canvas:{}},{show_player:true}])
    assert.deepEqual(frame([grid(0,'a',0)],override),{platform:'douyin',participants:[]});
});

test('十麦位只有两人时采用九席布局，兼容录制中的布局切换',async()=>{
  const ten=roster([user(9,guestId,0),user(0,anchorId,0)],10,26);
  ten.data.positions[0].hide_status=2;
  const snapshot=await resolver(ten).load(26),time={time:0,end:5};
  const grids=[grid(9,'mic_'+guestId,1),grid(0,'mic_'+anchorId,0),{p:4,type:2,visible:0,uid_str:''}];
  const cards=linkmicCards(mergeRadioTimeline([{...time,...frame(grids,{ui_layout:26})}],
    [{...time,...snapshot}],'s')[0],720,1280);
  assert.equal(cards.length,9);
  assert.equal(cards.filter(p=>!p.occupied).length,7);
  assert.equal(cards[0].text,'用户0');
  assert.equal(cards[1].text,'用户9');
  assert.equal(cards[1].avatar,avatar);
  assert.equal(cards[1].speaking,true);
  const lag=linkmicCards(mergeRadioTimeline([{...time,...frame(grids)}],[],'s')[0],720,1280);
  assert.equal(lag.length,9);
  assert.equal(lag[1].occupied,true);
});

test('普通大语音房完整读取所有在麦身份，展示上限与原始麦位编号无关',async()=>{
  for(const capacity of [20,30,40]) {
    const give=Array.from({length:capacity},(_,i)=>user(i,i===0?anchorId:String(200+i),0));
    const response=roster(give,capacity,76);
    assert.equal(await resolver(response).load(),null);
    const snapshot=await resolver(response).load(76),size=Math.min(capacity,30);
    assert.equal(snapshot.seatCount,capacity-1);
    assert.equal(snapshot.participants.length,capacity);
    const observed=frame(snapshot.participants.map(p=>grid(p.position,p.linkId,1)),{ui_layout:76});
    assert.equal(observed.participants.length,capacity);
    const selection={time:0,end:5};
    const render=state=>linkmicCards(mergeRadioTimeline([{...selection,...state}],[{...selection,...snapshot}],'s')[0],720,1280);
    const full=render(observed);
    assert.equal(full.length,size);
    assert.equal(full.at(-1).person.position,size-1);
    if(capacity===40){
      const sparse=render(frame([grid(39,'mic_239',1)],{ui_layout:76}));
      assert.equal(sparse.length,9);
      assert.equal(sparse[1].text,'用户39');
      assert.equal(sparse[1].speaking,true);
    }
  }
});

test('合唱按同场名单选出前三十位在麦嘉宾，未上麦的原始位置不占显示名额',async()=>{
  const time={time:0,end:5};
  const users=Array.from({length:40},(_,i)=>user(i,i===0?anchorId:String(300+i),0));
  const response=roster(users,40,61);
  response.data.linker_base_info.scene=9;
  const snapshot=await resolver(response).load(61,9);
  assert.equal(await resolver(response).load(61,5),null);
  assert.equal(snapshot.seatCount,39);
  const extra={interactive_scene:9,sub_scene:9,ui_layout:61,event_params:{func_type:'chorus'},canvas:{width:720,height:1280}};
  const grids=users.map(person=>({uid_str:person.linkmic_id_str,type:0,talk:Number(person.user_position===29)})).reverse();
  const sample=frame(grids,extra);
  assert.equal(sample.participants.length,40);
  assert.equal(frame([{...grids[0],w:0.4,h:0.4,type:1}],extra).layout,undefined);
  const merged=mergeRadioTimeline([{...sample,...time,radioSubtitle:{linkId:users[29].linkmic_id_str,text:'合唱字幕'}}],[{...snapshot,...time}],'s')[0];
  assert.deepEqual(merged.participants.map(p=>p.position),Array.from({length:40},(_,i)=>i));
  assert.equal(merged.participants[29].speaking,true);
  assert.equal(merged.participants[29].name,'用户29');
  assert.equal(merged.radioSubtitle.position,29);
  assert.equal(linkmicCards(merged,720,1280).filter(p=>p.position!==undefined).length,30);
  assert.equal(linkmicCards(merged,720,1280).some(p=>p.text==='用户30'),false);
  const foreign=mergeRadioTimeline([{...sample,...time}],[{...snapshot,...time,channel:'999'}],'s')[0];
  assert.deepEqual(foreign.participants,sample.participants);
  assert.ok(linkmicCards(foreign,720,1280).filter(card=>card.occupied).every(card=>!card.avatar&&!card.person.name));
  assert.deepEqual(mergeRadioTimeline([{...sample,...time}],[{...snapshot,...time}],'s',{expectedRoom:'999'}),[]);
  const quiet=mergeRadioTimeline([{...frame([],extra),...time}],[{...snapshot,...time}],'s')[0];
  assert.equal(linkmicCards(quiet,720,1280).filter(p=>!p.occupied).length,9);
  const sparse=mergeRadioTimeline([{...frame(grids.slice(0,1),extra),...time,radioSubtitle:{linkId:users[39].linkmic_id_str,text:'高号麦字幕'}}],
    [{...snapshot,...time}],'s')[0];
  const cards=linkmicCards(sparse,720,1280);
  assert.equal(cards[1].text,'用户39');
  assert.equal(cards.find(p=>p.subtitle).text,'用户39');
});

test('合唱上麦先显示占位，旧座位的头像、昵称和字幕不会串给新嘉宾',()=>{
  const extra={interactive_scene:9,sub_scene:9,ui_layout:61,event_params:{func_type:'chorus'},canvas:{width:720,height:1280}};
  const current=ids=>frame(ids.map((uid_str,i)=>({uid_str,type:0,talk:Number(i>0)})),extra);
  const host={linkId:'host',position:0,id:anchorId,name:'房主',avatarUrl:avatar,owner:true},old={linkId:'old',position:1,id:'111',name:'旧嘉宾',avatarUrl:avatar};
  const next={linkId:'new',position:1,id:'222',name:'新嘉宾',avatarUrl:'https://p3.douyinpic.com/new.jpeg'};
  const frames=[
    {...current(['host','old']),time:1,end:2},
    {...current(['host','new']),time:2,end:5,radioSubtitle:{linkId:'old',text:'旧字幕'}},
    {...current(['host','new']),time:5,end:6,radioSubtitle:{linkId:'new',text:'新字幕'}},
  ];
  const snapshot={channel:roomId,layoutId:61,scene:9,seatCount:29};
  const result=mergeRadioTimeline(frames,[
    {...snapshot,time:1.5,end:4,participants:[host,old]},
    {...snapshot,time:4,end:6,participants:[host,next]},
  ],'source');
  const cardsAt=time=>linkmicCards(result.find(e=>e.time<=time&&time<e.end),720,1280);
  const initial=cardsAt(1).filter(card=>card.occupied);
  assert.equal(initial.length,2);
  assert.ok(initial.every(card=>!card.avatar&&!card.person.name));
  const waiting=cardsAt(2),placeholder=waiting.find(card=>card.person?.linkId==='new');
  assert.equal(waiting[0].text,'房主');
  assert.ok(placeholder?.occupied);
  assert.equal(placeholder.speaking,true);
  assert.ok(!placeholder.avatar&&!placeholder.person.name);
  assert.ok(!waiting.some(card=>card.text==='旧嘉宾'||card.subtitle));
  assert.equal(cardsAt(4).find(card=>card.person?.linkId==='new').text,'新嘉宾');
  assert.equal(cardsAt(5).find(card=>card.person?.linkId==='new').avatar,next.avatarUrl);
  assert.ok(cardsAt(5).some(card=>card.subtitle&&card.text==='新字幕'));
});
