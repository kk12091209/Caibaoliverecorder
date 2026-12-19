import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {ref} from 'vue';
import {createApp} from './helpers/authenticated-app.js';
import {api} from '../src/api.js';
import {useSessionEdits} from '../src/use-session-edits.js';
import {useMaterialPages} from '../src/use-material-pages.js';

async function service(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'caibo-workbench-edit-'));
  const app=await createApp({data:root,projectRoot:root,ffmpeg:process.execPath,ffprobe:process.execPath,noRecorder:true,port:0,automaticClean:false,preparation:false,compact:false});
  t.after(async()=>{await app.close();await rm(root,{force:true,recursive:true});});
  const request=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(input,options)=>{
    if(typeof input!=='string'||!input.startsWith('/api/'))return request(input,options);
    const headers=new Headers(options?.headers);
    headers.set('Authorization','Basic '+Buffer.from('caibao:'+app.runtime.uiToken).toString('base64'));
    return request(new URL(input,app.runtime.origin),{...options,headers});
  });
  return app;
}
async function editorWindow(id){
  const edit=ref(), errors=[];
  const editor=useSessionEdits({api,edit,selected:ref(id),selectionReady:ref(true),selectionVersion:()=>1,tell:message=>errors.push(message)});
  editor.accept(id,(await api('sessions/'+id)).edit,true);
  return {...editor,edit,errors};
}
test('two workbench windows keep drafts, merge independent edits, and resolve competing range changes',async t=>{
  const app=await service(t);
  const {id}=app.store.createSession({status:'finished'});
  app.store.run('UPDATE sessions SET duration=60 WHERE id=?',id);
  const a=await editorWindow(id), b=await editorWindow(id);
  const range=(start,end)=>({start,end,selected:true});
  a.edit.value.ranges.push(range(1,5));
  assert.equal(await a.save(),true);
  b.edit.value.excluded=['x'];b.edit.value.undo=['x'];
  assert.equal(await b.save(),false);assert.equal(b.editConflict.value,'changed');
  b.accept(id,(await api('sessions/'+id)).edit,false);
  assert.equal(b.edit.value.revision,0);assert.deepEqual(b.edit.value.excluded,['x']);
  assert.equal(await b.resolveConflict(true),true);
  assert.equal(b.edit.value.revision,2);assert.deepEqual(b.edit.value.ranges,[range(1,5)]);
  assert.deepEqual(b.edit.value.excluded,['x']);assert.equal(b.unsavedEdit.value,false);
  a.accept(id,(await api('sessions/'+id)).edit,false);
  a.edit.value.ranges=[range(6,9)];assert.equal(await a.save(),true);
  b.edit.value.ranges=[range(10,20)];assert.equal(await b.save(),false);
  assert.equal(await b.resolveConflict(true),false);assert.equal(b.editConflict.value,'overlap');
  assert.deepEqual(app.store.edit(id).ranges,[range(6,9)]);
  assert.equal(await b.resolveConflict(false),true);
  assert.equal(b.edit.value.revision,3);assert.deepEqual(b.edit.value.ranges,[range(6,9)]);
  b.edit.value.ranges=[range(2,8)];assert.equal(await b.save(),true);
  a.edit.value.ranges=[range(22,33)];assert.equal(await a.save(),false);
  assert.equal(await a.resolveConflict(true),false);assert.equal(await a.resolveConflict(true),true);
  assert.deepEqual(app.store.edit(id).ranges,[range(22,33)]);
});

test('a completed deletion invalidates another window’s cached and in-flight pages even if the pending snapshot is missed',{timeout:15000},async t=>{
  const app=await service(t);
  const rows=[];
  app.store.transaction(()=>{for(let i=0;i<205;i++)rows.push(app.store.createSession({status:'finished',created:new Date(100000+i*1000).toISOString()}));});
  const state=ref(await api('state'));
  let release, began;
  const waiting=new Promise(resolve=>{began=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  let delay=true, reload;
  const reloaded=new Promise(resolve=>{reload=resolve;});
  const pages=useMaterialPages({state,async api(...args){
    const result=await api(...args);
    if(delay){delay=false;began();await gate;}
    return result;
  },onError:assert.fail,onReloaded:reload});
  t.after(pages.close);
  pages.acceptState(state.value);
  const inFlight=pages.loadOlderSessions();await waiting;
  await api('sessions/'+rows[0].id+'/delete',{confirmed:true});
  state.value=await api('state');
  assert.equal(state.value.pendingCleanup.length,0);
  pages.acceptState(state.value);release();await inFlight;await reloaded;
  assert.equal(pages.materialSessions.value.length,204);
  assert.ok(!pages.materialSessions.value.some(item=>item.id===rows[0].id));
  assert.ok(pages.materialSessions.value.some(item=>item.id===rows[1].id));
  await api('sessions/'+rows[1].id+'/delete',{confirmed:true});
  state.value=await api('state');pages.acceptState(state.value);
  while(pages.loadingOlder.value)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(pages.materialSessions.value.length,203);
  assert.ok(!pages.materialSessions.value.some(item=>item.id===rows[1].id));
});
test('publication cleanup waits keep recent and older materials available until physical deletion',async t=>{
  const recent={id:'recent',created:'2026-10-01'}, older={id:'older',created:'2026-09-01'};
  const state=ref({sessions:[recent],pendingCleanup:[],materialListVersion:'unchanged'});
  const pages=useMaterialPages({state,api:async()=>({sessions:[older],materialListVersion:'unchanged'}),onError:assert.fail});
  t.after(pages.close);
  const visible=()=>pages.materialSessions.value.map(row=>row.id);
  const accept=rows=>{state.value={...state.value,pendingCleanup:rows};pages.acceptState(state.value);};
  accept([]);
  await pages.loadOlderSessions();
  accept([recent,older].map(({id})=>({id,waitingForPublication:true})));
  assert.deepEqual(visible(),['recent','older']);
  accept([{id:'recent',waitingForPublication:true}]);
  assert.deepEqual(visible(),['recent','older']);
  accept([{id:'older'}, {id:'recent',waitingForPublication:true}]);
  assert.deepEqual(visible(),['recent']);
  accept([]);
  assert.deepEqual(visible(),['recent']);
});

test('API retains timeout and cancellation across the request and response body',async t=>{
  for (const name of ['TimeoutError','AbortError']){
    for (const duringBody of [false,true]){
      const ctrl=new AbortController();
      const abort=()=>{ctrl.abort(new DOMException(name,name));throw new DOMException('transport aborted','AbortError');};
      const mock=t.mock.method(globalThis,'fetch',async()=>duringBody?{json:async()=>abort()}:abort());
      await assert.rejects(api('state',undefined,{signal:ctrl.signal}),error=>error===ctrl.signal.reason);
      mock.mock.restore();
    }
  }
  t.mock.method(globalThis,'fetch',async()=>{throw new TypeError('offline');});
  await assert.rejects(api('state'),/本地服务/);
});

test('撤销跳过已单独恢复的记录，保存后再打开仍按最近排除顺序恢复',async t=>{
  const app=await service(t);
  const {id}=app.store.createSession({status:'finished'});
  const first=await editorWindow(id);
  assert.equal(first.lastExcludedId.value,undefined);
  await first.toggleExclusion('chat');
  await first.toggleExclusion('gift');
  assert.equal(first.lastExcludedId.value,'gift');
  await first.toggleExclusion('gift');
  assert.deepEqual(app.store.edit(id).undo,['chat']);
  const reopened=await editorWindow(id);
  assert.equal(reopened.lastExcludedId.value,'chat');
  await reopened.toggleExclusion(reopened.lastExcludedId.value);
  assert.equal(reopened.lastExcludedId.value,undefined);
  assert.deepEqual(app.store.edit(id).excluded,[]);
  assert.deepEqual(app.store.edit(id).undo,[]);
});

test('旧记录的无效撤销项不妨碍恢复，保存中连续操作不会再次排除',async t=>{
  const app=await service(t);
  const {id}=app.store.createSession({status:'finished'});
  app.store.saveEdit(id,{revision:0,ranges:[],excluded:['a','b'],undo:['a','b','restored']});
  const draft=await editorWindow(id);
  assert.equal(draft.lastExcludedId.value,'b');
  const saved=draft.toggleExclusion('b');
  assert.equal(draft.saving.value,true);
  assert.equal(await draft.toggleExclusion('b'),false);
  await saved;
  assert.equal(draft.lastExcludedId.value,'a');
  await draft.toggleExclusion('a');
  assert.equal(draft.lastExcludedId.value,undefined);
  assert.deepEqual(app.store.edit(id).excluded,[]);
});
