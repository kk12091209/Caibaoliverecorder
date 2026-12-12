import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createApp,fetch} from './helpers/authenticated-app.js';
import {saveGift} from '../server/gifts.js';
import {excludedMessages} from '../server/message-feed.js';
import {applyMessageEdit} from '../shared/message-edits.js';

async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'excluded-messages-'));
  const app=await createApp({data:root,port:0,noRecorder:true,preparation:false,compact:false,
    automaticClean:false,updatesAutoCheck:false,ffmpeg:'unused',ffprobe:'unused'});
  t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});});
  await app.startupRecovery;
  app.ingestor.stop();
  const {store}=app;
  for(const id of ['local','other']){
    store.createSession({id,status:'finished'});
    const source=store.addSource(id,path.join(root,id+'.flv'),0);
    store.run('INSERT INTO danmaku VALUES(?,?,?,?,?,?,?,?)',id+'-chat',id,source.id,7100,'观众','原始弹幕','d','16777215');
    store.run('INSERT INTO danmaku_senders VALUES(?,?,?)',id+'-chat','bilibili','123');
    for(const type of ['gift','guard','sc']){
      saveGift(store,{id:id+'-'+type,session:id,source:source.id,time:5,platform:'bilibili',type,
        user:'送礼者',name:{gift:'花花',guard:'舰长',sc:'醒目留言'}[type],giftId:'1',count:2,
        totalPrice:30,currency:'CNY',icon:'https://i0.hdslb.com/gift.png',senderId:'456',comment:'留言内容'});
    }
  }
  const read=(ids,session='local')=>fetch(`${app.runtime.origin}/api/sessions/${session}/excluded-messages`,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids})
  });
  return {store,read};
}

test('按草稿排除顺序读取全场弹幕及各类礼物，不读取其他素材或修改剪辑',async t=>{
  const {store,read}=await fixture(t);
  const edit=store.saveEdit('local',{...store.edit('local'),excluded:['local-chat'],undo:['local-chat'],
    messageEdits:{'local-chat':{user:'匿名',text:'修正内容'}}});
  const response=await read(['local-sc','other-gift','local-chat','missing','local-guard','other-chat','local-gift','local-chat']);
  assert.equal(response.status,200);
  const {rows}=await response.json();
  assert.deepEqual(rows.map(row=>row.id),['local-sc','local-chat','local-guard','local-gift']);
  const [sc,chat,guard,gift]=rows;
  assert.deepEqual(chat,{id:'local-chat',user:'观众',text:'原始弹幕',type:'d',time:7100});
  assert.equal(applyMessageEdit(chat,edit.messageEdits).text,'修正内容');
  assert.equal(sc.text,'留言内容');
  assert.equal(guard.name,'舰长');
  assert.equal(gift.text,'送礼者 · 花花 × 2 · ¥30');
  assert.match(gift.iconUrl,/^\/api\/gift-icons\/[0-9a-f]{64}\.png$/);
  assert.deepEqual(Object.keys(gift).sort(),['id','type','time','user','text','platform','name','count','totalPrice','currency','iconUrl'].sort());
  assert.deepEqual(store.edit('local'),edit);
  assert.deepEqual(await (await read(['other-chat','other-gift','missing'])).json(),{rows:[]});
  assert.equal((await read(['local-chat'],'deleted')).status,404);
});

test('查询限制为 1 到 100 个有效 ID，拒绝类型错误、超长与空白',async t=>{
  const {read}=await fixture(t);
  for(const ids of [undefined,null,[],{},'local-chat',[1],[null],[''],[' '],['a\0b'],['x'.repeat(101)],Array(101).fill('local-chat')]){
    assert.equal((await read(ids)).status,400);
  }
  const ids=Array.from({length:99},(_,i)=>'missing-'+i);
  const result=await read([...ids,'local-chat']);
  assert.equal(result.status,200);
  assert.deepEqual((await result.json()).rows.map(row=>row.id),['local-chat']);
});

test('批量查询通过 ID 索引获取记录，不遍历整场弹幕和礼物',async t=>{
  const {store}=await fixture(t);
  const plans=[];
  excludedMessages({all(sql,...args){
    plans.push(...store.all('EXPLAIN QUERY PLAN '+sql,...args).map(row=>row.detail));
    return store.all(sql,...args);
  }},'local',['local-chat','local-gift']);
  for(const table of ['danmaku','gift_events']){
    assert.ok(plans.some(detail=>detail.includes(table)&&detail.includes('(id=?)')),plans.join('\n'));
  }
});
