import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../server/store.js';
import {LinkmicIndex} from '../server/linkmic.js';
import {observeRadioSubtitle,RADIO_SUBTITLE_TTL} from '../server/radio-subtitles.js';
import {linkmicEventAt} from '../shared/linkmic-labels.js';
import {seiTag} from './helpers/linkmic-sei.js';

const roomId='7714741751151348507', a='12345678901234567890_11', b='12345678901234567890_22';
const item=(user_id,text,sequence=1,definite=false)=>({user_id,text,sequence,definite});
const packet=(...subtitles)=>({audio_subtitle:{subtitles}});
const seats=[{position:0,linkId:a},{position:6,linkId:b}];
const frame={layout:'douyin-radio',channel:roomId,participants:seats};

test('字幕以各人的草稿和定稿分别修订，保留原话，B 帧呈现顺序回退时不会复现旧草稿',()=>{
  const state={};
  const read=(t,f,...items)=>observeRadioSubtitle(state,t,f,packet(...items),roomId);
  assert.equal(read(.5,null,item(a,'场外')),undefined);
  assert.equal(read(1,frame,item(a,'第一稿',860)).data.text,'第一稿');
  assert.equal(read(1.4,null,item(a,'修正词',861)).data.text,'修正词');
  assert.equal(read(1.35,null,item(a,'新词替代整句',863)).time,1.4);
  assert.equal(read(1.45,null,item(a,'旧草稿',861)),undefined);
  assert.equal(read(1.8,null,item(a,'最终修正',24,true)).data.text,'最终修正');
  assert.equal(read(2,null,item(a,'旧定稿',23,true)),undefined);
  const guest=read(2.1,null,item(a,'下一句',865),item(b,'嘉宾原话',18,true));
  assert.deepEqual(guest.data,{channel:roomId,position:6,linkId:b,text:'嘉宾原话'});
});

test('不在核实的麦位及频道内的文字、嵌套聊天、隐藏布局、无信号和过期都不生成字幕',()=>{
  const state={};
  const read=(t,f,v)=>observeRadioSubtitle(state,t,f,v,roomId);
  assert.equal(read(0,{...frame,channel:'wrong'},packet(item(a,'不该出现'))),undefined);
  assert.equal(read(1,frame,{chat:{audio_subtitle:{subtitles:[item(a,'嵌套私聊')]}}}),undefined);
  assert.equal(read(1.1,null,packet(item('false','其他人'))),undefined);
  assert.equal(read(1.15,null,packet(item(a,'x'.repeat(2000)))),undefined);
  assert.equal(read(1.2,null,packet(item(a,'  测试\u202e\n文字  ',4))).data.text,'测试 文字');
  assert.deepEqual(read(1.25,null,{app_data:'bad',...packet(item(a,'错误布局',5))}).data,{});
  assert.equal(read(1.3,null,packet(item(a,'错误布局',6))),undefined);
  assert.ok(read(3,frame,packet(item(a,'新的',1))));
  assert.deepEqual(read(3.1,null,packet()).data,{});
  assert.equal(read(10,null,packet(item(a,'已过期',2))),undefined);
  assert.ok(read(11,frame,packet(item(a,'原场次',3))));
  assert.deepEqual(observeRadioSubtitle(state,11.1,undefined,packet(item(a,'换场旧包',4)),'1234').data,{});
  assert.equal(observeRadioSubtitle(state,11.2,undefined,packet(item(a,'不同场次',5)),'1234'),undefined);
});

test('已完成的旧索引从原片恢复电台字幕，分片起点、换位、他场和退出后不继承字幕',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-radio-captions-'));
  const store=new Store(path.join(root,'data'));
  const index=new LinkmicIndex(store);
  t.after(async()=>{await index.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  const session=store.createSession({room:0,status:'finished'});
  const file=path.join(root,'history.flv');
  const grid=(p,uid_str)=>({p,uid_str,type:2,w:0,h:0,visible:1});
  const app=(grids,channel=roomId)=>({app_data:{ver:3,ui_layout:27,interactive_scene:5,sub_scene:5,
    canvas:{width:360,height:640},channel_id:channel,grids}});
  const parts=[
    [0,packet(item(a,'前序未核实'))],[.1,app([grid(0,a),grid(6,b)])],
    [.2,packet(item(a,'甲的第一稿',800))],[.3,packet(item(a,'修正后的整句',1,true))],
    [.6,packet(item(b,'乙原话',650))],[.8,packet(item('陌生','不允许'))],
    [1.1,app([grid(0,a)])],[1.3,app([grid(0,a),grid(6,b)])],
    [2,packet(item(a,'现有字幕',803))],[5,packet(item(a,'有效',805))],
    [5.1,app([grid(0,a)],'1234')],[5.2,packet(item(a,'其他场次',806))],
    [6,app([grid(0,a)])],[6.1,packet(item(a,'最后一句'))],
  ];
  await fs.writeFile(file,Buffer.concat([Buffer.from('464c5601050000000900000000','hex'),...parts.map(([time,v])=>seiTag(v,100,time))]));
  const source=store.addSource(session.id,file,0,undefined,true);
  store.run('UPDATE sources SET closed=2,duration=11 WHERE id=?',source.id);
  store.setting('douyin-session:'+session.id,{platform:'douyin',roomId});
  store.setting('linkmic-owner:'+source.id,{roomId});
  store.setting('linkmic-index:'+source.id,{version:10,complete:true});
  await index.ensure(session.id);
  const all=index.events(session.id),at=t=>linkmicEventAt(all,t)?.radioSubtitle;
  assert.equal(at(.05),undefined);
  assert.equal(at(.24)?.text,'甲的第一稿');
  assert.equal(at(.4)?.text,'修正后的整句');
  assert.deepEqual(at(.75),{linkId:b,position:6,text:'乙原话'});
  assert.equal(linkmicEventAt(index.events(session.id,.72,.78),.74)?.radioSubtitle?.text,'乙原话');
  assert.equal(at(1.2),undefined);
  assert.equal(at(1.4),undefined);
  assert.equal(at(2.2)?.text,'现有字幕');
  assert.equal(at(2+RADIO_SUBTITLE_TTL+.01),undefined);
  assert.equal(at(5.3),undefined);
  assert.equal(at(6.2)?.text,'最后一句');
  assert.equal(at(9),undefined);
  assert.equal(store.all('SELECT data FROM radio_subtitles').some(row=>/前序未核实|不允许|其他场次/.test(row.data)),false);
  const before=store.get('SELECT COUNT(*) n FROM radio_subtitles').n;
  await index.ensure(session.id);
  assert.equal(store.get('SELECT COUNT(*) n FROM radio_subtitles').n,before);
});
