import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {Store} from '../server/store.js';
import {messageFeed} from '../server/message-feed.js';
import {saveGift} from '../server/gifts.js';

test('弹幕、改名、礼物、醒目留言及抽奖按字面匹配，保留用户 ID 和翻页',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'feed-literal-')),store=new Store(root);
  t.after(async()=>{store.close();await fs.rm(root,{recursive:true,force:true});});
  const {id}=store.createSession({status:'finished'});
  store.run('UPDATE sessions SET duration=30 WHERE id=?',id);
  const source=store.addSource(id,path.join(root,'t.flv'),0);
  for(const [i,text] of ['普通','进度100%','你好!_','旧文'].entries())
    store.run('INSERT INTO danmaku VALUES(?,?,NULL,?,?,?,?,?)','m'+i,id,i,'昵称',text,'d','16777215');
  store.saveEdit(id,{...store.edit(id),messageEdits:{m3:{text:'新文',user:'A_B'}}});
  const gift={id:'g',time:5,type:'gift',session:id,source:source.id,user:'观众',platform:'bilibili',name:'彩虹%花',senderId:'7654321',giftId:'1',count:1,totalPrice:50,currency:'CNY',icon:''};
  saveGift(store,gift);saveGift(store,{...gift,id:'sc',type:'sc',time:6,name:'留言',user:'A\\B',comment:'真好_看'});
  store.run("INSERT INTO lottery_records(id,session,activity,room,time,first_seen,time_kind,phrase,state,last_live) VALUES('l',?,'1',1,7,0,'draw','中奖率5%','complete',0)",id);
  const ids=search=>messageFeed(store,id,{search}).rows.map(row=>row.id);
  assert.deepEqual(ids('%'),['m1','g','l']);
  assert.deepEqual(ids('_'),['m2','m3','sc']);
  assert.deepEqual(ids('!_'),['m2']);
  assert.deepEqual(ids('\\'),['sc']);
  assert.deepEqual(ids('7654321'),['g','sc']);
  assert.deepEqual(ids('中奖率'),['l']);
  const page=messageFeed(store,id,{search:'%',limit:2});
  assert.equal(page.hasAfter,true);
  assert.deepEqual(messageFeed(store,id,{search:'%',cursor:page.after}).rows.map(row=>row.id),['l']);
  store.run("UPDATE lottery_records SET note='备注_1' WHERE id='l'");
  assert.deepEqual(ids('%'),['m1','g']);
  assert.deepEqual(ids('备注_'),['l']);
});
