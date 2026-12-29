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
async function editorWindow(id,request=api){
  const edit=ref(), errors=[];
  const editor=useSessionEdits({api:request,edit,selected:ref(id),selectionReady:ref(true),selectionVersion:()=>1,tell:message=>errors.push(message)});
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

const custom=(id,time,text='弹幕')=>({id:'custom-00000000-0000-4000-8000-'+String(id).padStart(12,'0'),time,user:'观众',text});

test('表单提交失败后取消，不污染勾选和重连时保存的草稿',async t=>{
  const app=await service(t);
  const {id}=app.store.createSession({status:'finished'});
  app.store.run('UPDATE sessions SET duration=60 WHERE id=?',id);
  const original=custom(1,3),addition=custom(2,2);
  app.store.saveEdit(id,{revision:0,ranges:[{start:0,end:6}],customMessages:[original]});
  let offline=true;
  const editor=await editorWindow(id,(route,data,options)=>{
    if(offline&&data)throw Object.assign(new Error('未写入'),{status:503});
    return api(route,data,options);
  });
  const {edit}=editor;
  assert.equal(await editor.saveForm({...edit.value,customMessages:[original,addition],highlighted:[addition.id]}),false);
  assert.equal(editor.unsavedEdit.value,false);
  assert.deepEqual(edit.value.customMessages,[original]);
  assert.equal(await editor.toggleExclusion('chat'),false);
  assert.equal(editor.unsavedEdit.value,true);
  assert.equal(await editor.saveForm({...edit.value,customMessages:[{...original,text:'已取消的内容'}]}),false);
  assert.equal(editor.unsavedEdit.value,true);
  assert.deepEqual(edit.value.excluded,['chat']);
  offline=false;
  edit.value.ranges[0].selected=false;
  assert.equal(await editor.save(),true);
  const saved=app.store.edit(id);
  assert.deepEqual(saved.customMessages,[original]);
  assert.deepEqual(saved.highlighted??[],[]);
  assert.deepEqual(saved.excluded,['chat']);
  assert.equal(saved.ranges[0].selected,false);
});

test('补录更早的弹幕后回包丢失，读回已提交的内容，不重复添加',async t=>{
  const app=await service(t);
  const {id}=app.store.createSession({status:'finished'});
  app.store.run('UPDATE sessions SET duration=60 WHERE id=?',id);
  const original=custom(1,20),addition=custom(2,5);
  app.store.saveEdit(id,{revision:0,customMessages:[original]});
  const editor=await editorWindow(id,async(route,data,options)=>{
    const value=await api(route,data,options);
    if(data)throw new Error('响应丢失');
    return value;
  });
  assert.equal(await editor.saveForm({...editor.edit.value,customMessages:[original,addition]}),true);
  assert.deepEqual(editor.edit.value.customMessages,[addition,original]);
  assert.equal(editor.edit.value.revision,2);
  assert.equal(editor.unsavedEdit.value,false);
  assert.deepEqual(editor.errors,[]);
});

test('表单遇到其他窗口修改时仍可选择合并或放弃，不覆盖新版本',async t=>{
  const app=await service(t);
  const {id}=app.store.createSession({status:'finished'});
  app.store.run('UPDATE sessions SET duration=60 WHERE id=?',id);
  const editor=await editorWindow(id),other=await editorWindow(id);
  await other.toggleExclusion('kept');
  const message=custom(1,3);
  assert.equal(await editor.saveForm({...editor.edit.value,customMessages:[message]}),false);
  assert.equal(editor.editConflict.value,'changed');
  const another=custom(2,7);
  assert.equal(await editor.saveForm({...editor.edit.value,customMessages:[message,another]}),false);
  assert.equal(app.store.edit(id).customMessages,undefined);
  assert.equal(await editor.resolveConflict(true),true);
  assert.deepEqual(app.store.edit(id).customMessages,[message,another]);
  assert.deepEqual(app.store.edit(id).excluded,['kept']);
  other.accept(id,app.store.edit(id),false);
  await other.toggleExclusion('also-kept');
  assert.equal(await editor.saveForm({...editor.edit.value,customMessages:[custom(1,4),another]}),false);
  assert.equal(await editor.resolveConflict(false),true);
  assert.deepEqual(editor.edit.value.customMessages,[message,another]);
  assert.deepEqual(editor.edit.value.excluded,['kept','also-kept']);
});

test('有草稿只拦截本素材的弹幕导出，已确认的剪辑版本不能被静默替换',async t=>{
  const app=await service(t);
  const sessions=['当前素材','另一份素材'].map(title=>{
    const {id}=app.store.createSession({status:'finished',title});
    app.store.run('UPDATE sessions SET duration=60 WHERE id=?',id);
    return app.store.session(id);
  });
  const [first,second]=sessions;
  const selected=ref(first.id),selectionReady=ref(true),edit=ref();
  const editor=useSessionEdits({selected,selectionReady,edit,selectionVersion:()=>1,tell:()=>{},
    api:async()=>{throw new Error('未写入');}});
  editor.accept(first.id,app.store.edit(first.id),true);
  await editor.toggleExclusion('hidden');
  const requests=[];
  t.mock.method(app.media,'enqueue',async(id,body)=>{requests.push({id,body});return {id:'job'};});
  const previous=globalThis.window;
  globalThis.window={};
  t.after(()=>{if(previous===undefined)delete globalThis.window;else globalThis.window=previous;});
  const {useExportDialog}=await import('../src/use-export-dialog.js');
  const dialog=useExportDialog({state:ref({sessions}),selected,selectionReady,editor,edit,activeSession:ref(first),
    selectedRanges:ref([{start:0,end:5}]),modal:ref(''),modalBusy:ref(false),tell:()=>{},refresh:async()=>{},closeContext:()=>{}});
  dialog.openExport();
  for(const mode of ['dual','danmaku']){
    dialog.exportMode.value=mode;
    assert.match(dialog.exportBlock.value,/未保存/);
    await dialog.exportClip();
  }
  assert.equal(requests.length,0);
  dialog.exportMode.value='clean';
  assert.equal(dialog.exportBlock.value,'');
  await dialog.exportClip();
  assert.equal(requests[0].body.mode,'clean');
  assert.equal(requests[0].body.expectedRevision,undefined);
  await dialog.openFullExport(second);
  await dialog.exportClip();
  assert.equal(requests[1].id,second.id);
  assert.equal(requests[1].body.expectedRevision,0);
  selected.value=second.id;
  editor.accept(second.id,app.store.edit(second.id),true);
  await dialog.openFullExport(first);
  assert.match(dialog.exportBlock.value,/未保存/);
  await dialog.exportClip();
  assert.equal(requests.length,2);
  await dialog.openFullExport(second);
  editor.accept(second.id,app.store.saveEdit(second.id,{revision:0,excluded:['x']}),false);
  assert.match(dialog.exportBlock.value,/已更改/);
  await dialog.exportClip();
  assert.equal(requests.length,2);
});
