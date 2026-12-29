import { recordingSeamAliases, projectedEventTime } from '../shared/recording-seams.js';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { chatRate, validateChatRate } from './chat-rules.js';
import { customRow } from '../shared/custom-messages.js';
import { orderedLayout, placeLocalComments, affectedSecond, editSecond, resumeBefore, layoutCommentsAsync, assertRenderActive } from './render-layout.js';

// Keep the row limit fixed across yields and any full rebuild.
async function readLayoutRows(store,id,from,until,aliases,signal) {
  const rows=[];
  let cursor=from;
  while(cursor<until) {
    assertRenderActive(signal);
    const batch=store.all(`SELECT d.rowid AS rowid,d.*,COALESCE(f.reason='lottery',0) AS lottery,
      COALESCE(f.reason IN ('length','repeat'),0) AS policyFiltered
      FROM danmaku d LEFT JOIN danmaku_filters f ON f.message=d.id WHERE d.session=? AND d.rowid>? AND d.rowid<=? ORDER BY d.rowid LIMIT 2048`,id,cursor,until);
    if(!batch.length)break;
    if(aliases?.size)for(const row of batch)row.time=projectedEventTime(aliases,row.source,row.time);
    rows.push(...batch);cursor=batch.at(-1).rowid;await yieldTurn();
  }
  return rows;
}

export async function layout(pipeline, id,signal,rate=chatRate(pipeline.store),geometry={}) {
  const {customMessages=[],messageEdits={},legacyPlacement,...rest}=geometry;
  if(legacyPlacement)return capturedLayout(pipeline, id,signal,rate,geometry);
  // Compute the unchanged recorded timeline once. Edits live on top of
  // that timeline, independently of which revision was previewed last.
  const work=pipeline.lastLayoutWork;
  const marks=rest.highlighted?[...rest.highlighted]:[];
  const base=await capturedLayout(pipeline, id,signal,rate,marks.length?{...rest,highlighted:[]}:rest);
  const ids=[...new Set([...Object.keys(messageEdits),...marks])];
  if(!ids.length&&!customMessages.length)return base;
  const previous=pipeline.localLayouts.get(base);
  const key=JSON.stringify([messageEdits,customMessages,marks]);
  if(previous?.key===key)return previous.messages;
  const revision=pipeline.store.layoutVersion?.(id),external=pipeline.store.get('PRAGMA data_version').data_version;
  const originals=new Map(ids.length?pipeline.store.all(
    'SELECT d.id,d.text FROM json_each(?) i CROSS JOIN danmaku d ON d.id=i.value WHERE d.session=?',
    JSON.stringify(ids),id).map(m=>[m.id,m.text]):[]);
  const messages=await placeLocalComments(base,geometry,originals,signal);
  if(revision!==pipeline.store.layoutVersion?.(id)||external!==pipeline.store.get('PRAGMA data_version').data_version)
    throw Object.assign(new Error('弹幕规则已更新，请重试。'),{code:'PREP_STALE'});
  if(!pipeline.store.db?.isTransaction){
    pipeline.localLayouts.set(base,{key,messages});
    if(base!==messages)pipeline.originalLayouts.set(messages,base);
  }
  const previousWork=work===pipeline.lastLayoutWork?{readRows:0,laidOut:0,incremental:false}:pipeline.lastLayoutWork;
  pipeline.lastLayoutWork={...previousWork,readRows:previousWork.readRows+originals.size,
    laidOut:previousWork.laidOut+originals.size+customMessages.length,total:messages.length};
  return messages;
}

async function capturedLayout(pipeline, id,signal,rate,geometry) {
  validateChatRate(rate);
  await pipeline.store.chatRules?.prepare(id);
  const revision=pipeline.store.layoutVersion?.(id), external=pipeline.store.get('PRAGMA data_version').data_version;
  const aliases=pipeline.store.seamSessions?.has(id) ? recordingSeamAliases(pipeline.store.sources(id)) : null;
  const {highlighted,messageEdits,...style}=geometry;
  const signature=JSON.stringify([revision,external,rate,style,!!highlighted,...(aliases??[])]),cached=pipeline.layouts.get(id);
  const edits=JSON.stringify([highlighted instanceof Set ? [...highlighted] : highlighted??[],messageEdits??{}]);
  const inTransaction=pipeline.store.db?.isTransaction;
  const match=!inTransaction && revision!==undefined && cached?.signature===signature;
  const same=match && cached.edits===edits;
  // Capture before yielding. An append while we are laying out an older
  // range must be seen on the next call. Writes in other rooms are irrelevant.
  const appends=pipeline.store.layoutAppends?.(id);
  const unchanged=match && appends!==undefined && appends===cached.appends;
  if(same && unchanged)return cached.messages;
  const stamp=pipeline.store.get('SELECT COALESCE(MAX(rowid),0) AS last FROM danmaku WHERE session=?',id);
  const readRows=from=>readLayoutRows(pipeline.store,id,from,stamp.last,aliases,signal);
  const previous=same ? cached.stamp : null;
  if (previous && stamp.last===previous.last) {
    const {count}=pipeline.store.get('SELECT COUNT(*) AS count FROM danmaku WHERE session=?',id);
    if (count===previous.count) {
      cached.appends=appends;
      return cached.messages;
    }
  }
  // Seam aliases may project a later source into an earlier second.
  const replay=second=>!geometry.customMessages?.length && !aliases?.size && Number.isFinite(second)
    ? resumeBefore(pipeline.store,id,cached,second,stamp.last) : null;
  let incremental=!!previous && stamp.last>previous.last,rows,resume;
  if(incremental){
    rows=await readRows(previous.last);
    const delta=appends-cached.appends;
    if(delta!==rows.length || pipeline.store.layoutAppends?.(id)!==appends){
      const prefix=pipeline.store.get('SELECT COUNT(*) AS count FROM danmaku WHERE session=? AND rowid<=?',id,previous.last);
      incremental=prefix.count===previous.count;
    }
    if(incremental){
      stamp.count=previous.count+rows.length;
      const second=affectedSecond(rows,cached.state.lastInput);
      if(Number.isFinite(second)){resume=replay(second);incremental=false;}
    }
  }else if(unchanged && !same && !aliases?.size && cached.messages.length>=2048 && stamp.last===cached.stamp.last){
    resume=replay(editSecond(pipeline.store,id,cached.edits,edits));
    if(resume)stamp.count=cached.stamp.count;
  }
  let fetched;
  if(resume){
    const tail=await readRows(resume.first-1);
    fetched=(rows?.length??0)+tail.length;
    rows=tail.filter(m=>m.time>=resume.second);
  }
  else if(!incremental){ rows=await readRows(0);stamp.count=rows.length; }
  const state=resume?.state??(incremental?{...cached.state,active:cached.state.active.slice(),rowUses:cached.state.rowUses.slice()}:{});
  // Custom rows belong to the submitted edit. Keep them out of SQLite's
  // append cursor and only insert them on a full layout, never twice.
  if (!incremental && geometry.customMessages?.length) rows.push(...geometry.customMessages.map(customRow));
  const added=await layoutCommentsAsync(rows,{rate,...geometry,signal,state});
  assertRenderActive(signal);
  if(revision!==pipeline.store.layoutVersion?.(id)||external!==pipeline.store.get('PRAGMA data_version').data_version)throw Object.assign(new Error('弹幕规则已更新，请重试。'),{code:'PREP_STALE'});
  let messages=incremental?cached.messages.concat(added):added;
  if(resume){
    messages=cached.messages.slice(0,resume.from);
    for(const m of added)messages.push(m);
  }
  orderedLayout(messages);
  pipeline.lastLayoutWork={incremental,readRows:fetched??rows.length,laidOut:added.length,total:messages.length,...(resume?{reused:resume.from}:{})};

  // SQLite triggers run before a potential rollback. Never make a
  // checkpoint out of the contents of an open local transaction.
  if(inTransaction || pipeline.store.db?.isTransaction) return messages;
  pipeline.layouts.delete(id);pipeline.layouts.set(id,{signature,edits,messages,stamp,state,appends});
  while(pipeline.layouts.size>2)pipeline.layouts.delete(pipeline.layouts.keys().next().value);
  return messages;
}
