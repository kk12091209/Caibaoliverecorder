import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { layoutComments } from '../server/render-layout.js';
import { customRow } from '../shared/custom-messages.js';
import { Store } from '../server/store.js';
import { excludedMessages, messageFeed } from '../server/message-feed.js';
import { validateCustomMessages } from '../shared/custom-messages.js';

function makeRow(time=1) {
  return {id:'custom-'+randomUUID(),time,user:'剪辑师',text:'100%_完成'};
}

test('custom messages use whole seconds in the recording and unique local identities',()=>{
  const item=makeRow(0);
  assert.deepEqual(validateCustomMessages([item],0.3),[item]);
  assert.throws(()=>validateCustomMessages([item,item],5));
  for(const patch of [{time:-1},{time:1.1},{time:5},{id:'captured'},{user:'  '},{text:'\n'},{text:'a'.repeat(201)}])
    assert.throws(()=>validateCustomMessages([{...item,...patch}],5));
});

test('custom additions survive the chat rate cap without replacing the original message',()=>{
  const original={id:'a',time:1,type:'d',text:'原文'},manual=customRow(makeRow());
  const rows=layoutComments([original,manual,{...original,id:'z'}],{rate:1});
  assert.deepEqual(rows.map(row=>row.id).sort(),['a',manual.id]);
});

test('custom feed paginates in both directions, searches, excludes and deletes without modifying captured chat',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-custom-'));
  const store=new Store(root),{id}=store.createSession({status:'finished'});
  t.after(async()=>{store.close();await fs.rm(root,{recursive:true,force:true});});
  store.run('UPDATE sessions SET duration=6 WHERE id=?',id);
  for(const time of [0,1,2,3])store.run('INSERT INTO danmaku VALUES(?,?,NULL,?,?,?,?,?)',
    'recorded'+time,id,time,'剪辑师','原文','d','16777215');
  const a=makeRow(),b=makeRow(2),c=makeRow(4);
  const saved=store.saveEdit(id,{...store.edit(id),customMessages:[c,b,a],highlighted:[a.id],excluded:[a.id],undo:[a.id]});
  assert.deepEqual(saved.customMessages,[a,b,c]);
  const read=options=>messageFeed(store,id,{limit:3,...options});
  const first=read({}),second=read({cursor:first.after}),third=read({cursor:second.after});
  assert.deepEqual([...first.rows,...second.rows,...third.rows].map(row=>row.id),
    ['recorded0',a.id,'recorded1',b.id,'recorded2','recorded3',c.id]);
  assert.deepEqual(read({direction:'before',cursor:second.before}).rows,first.rows);
  assert.deepEqual(read({search:'%_'}).rows.map(row=>row.id),[a.id,b.id,c.id]);
  assert.deepEqual(read({search:'完成',searchKind:'gifts'}).rows,[]);
  assert.ok(read({sender:{mode:'name',name:a.user}}).rows.every(row=>!row.custom));
  assert.equal(excludedMessages(store,id,[a.id])[0].custom,true);
  const oldClient=store.saveEdit(id,{revision:saved.revision,ranges:[],excluded:saved.excluded,undo:saved.undo});
  assert.deepEqual(oldClient.customMessages,[a,b,c]);
  const deleted=store.saveEdit(id,{...oldClient,customMessages:[]});
  assert.equal(deleted.customMessages,undefined);
  assert.deepEqual(deleted.excluded,[]);assert.deepEqual(deleted.undo,[]);assert.equal(deleted.highlighted,undefined);
  assert.equal(store.messages(id).length,4);
  assert.equal(store.get('SELECT count(*) AS n FROM danmaku WHERE session=? AND text=?',id,'原文').n,4);
});
