import { computed, ref } from 'vue';
import { messageEditsKey } from '../shared/message-edits.js';

const copy = value => JSON.parse(JSON.stringify(value));
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const sameEdits = (left, right) =>
  ['ranges','excluded','undo','highlighted'].every(key => same(left[key] ?? [], right[key] ?? [])) &&
  same(left.customMessages??[],right.customMessages??[]) &&
  messageEditsKey(left.messageEdits) === messageEditsKey(right.messageEdits);

function mergeEdits(base, draft, latest) {
  const merged=copy(latest);
  let overlap=false;
  if (!same(base.ranges,draft.ranges)) {
    overlap=!same(base.ranges,latest.ranges)&&!same(draft.ranges,latest.ranges);
    merged.ranges=copy(draft.ranges);
  }
  if (!same(base.undo,draft.undo)) {
    const prefix=base.undo.length;
    if(same(base.undo,latest.undo)||same(draft.undo,latest.undo))merged.undo=copy(draft.undo);
    else if(same(draft.undo.slice(0,prefix),base.undo)&&same(latest.undo.slice(0,prefix),base.undo))
      merged.undo=[...latest.undo,...draft.undo.slice(prefix)].slice(-100);
    else {overlap=true;merged.undo=copy(draft.undo);}
  }
  for (const field of ['excluded','highlighted']) {
    const original=new Set(base[field]), local=new Set(draft[field]);
    const ids=new Set(latest[field]);
    for(const id of original)if(!local.has(id))ids.delete(id);
    for(const id of local)if(!original.has(id))ids.add(id);
    merged[field]=[...ids];
  }
  const entries=value=>new Map((value.customMessages||[]).map(row=>[row.id,row]));
  const original=entries(base),local=entries(draft),remote=entries(latest);
  for(const id of new Set([...original.keys(),...local.keys()])){
    if(same(original.get(id),local.get(id)))continue;
    if(!same(original.get(id),remote.get(id))&&!same(local.get(id),remote.get(id)))overlap=true;
    if(local.has(id))remote.set(id,local.get(id));else remote.delete(id);
  }
  if(base.customMessages||draft.customMessages||latest.customMessages)merged.customMessages=[...remote.values()];
  const patches=new Map(Object.entries(latest.messageEdits ?? {}));
  for(const id of new Set([...Object.keys(base.messageEdits ?? {}),...Object.keys(draft.messageEdits ?? {})])){
    const before=base.messageEdits?.[id], after=draft.messageEdits?.[id], remote=patches.get(id);
    if(same(before,after))continue;
    if(!same(before,remote)&&!same(after,remote))overlap=true;
    if(after)patches.set(id,after);else patches.delete(id);
  }
  merged.messageEdits=Object.fromEntries(patches);
  return {merged,overlap};
}

export function useSessionEdits({selected,selectionReady,edit,api,tell,selectionVersion}){
  const drafts=ref(new Map()), saving=ref(false);
  const excluded=computed(()=>new Set(edit.value.excluded));
  // Older edits may still list messages that were individually restored.
  const lastExcludedId=computed(()=>edit.value.undo.findLast(id=>excluded.value.has(id)));
  function toggleExclusion(id){
    if(!id||saving.value||!selectionReady.value)return false;
    const draft=edit.value;
    if(excluded.value.has(id)){
      draft.excluded=draft.excluded.filter(item=>item!==id);
      draft.undo=draft.undo.filter(item=>item!==id);
    }else{
      draft.excluded.push(id);
      draft.undo.push(id);
    }
    return save();
  }
  let base;
  const unsavedEdit=computed(()=>drafts.value.has(selected.value));
  const editConflict=computed(()=>drafts.value.get(selected.value)?.conflict);
  function accept(id,server,initial){
    if(id!==selected.value||saving.value&&!initial)return;
    const entry=drafts.value.get(id);
    if(!initial&&(entry||base?.revision>=server.revision))return;
    base=copy(entry?.base??server);
    edit.value=copy(entry?.draft??server);
    return true;
  }
  function forget(id){drafts.value.delete(id);}
  function current(id,version){return id===selected.value&&version===selectionVersion();}
  async function read(id){return (await api('sessions/'+id,undefined,{signal:AbortSignal.timeout(8000)})).edit;}
  function saved(id,version,result){
    forget(id);
    if(!current(id,version))return false;
    base=copy(result);edit.value=copy(result);return true;
  }
  async function submit(id,version,entry){
    try{
      const result=await api('sessions/'+id+'/edit',entry.draft,{signal:AbortSignal.timeout(10000)});
      return saved(id,version,result);
    }catch(error){
      if(error.status===409){
        entry.conflict='changed';
        try{
          const latest=await read(id);
          if(latest.revision===entry.draft.revision+1&&sameEdits(latest,entry.draft))
            return saved(id,version,latest);
        }catch{/* A later conflict action can fetch the revision again. */}
      }
      if(current(id,version))tell(error.message);
      return false;
    }
  }
  function capture(id){
    const entry=drafts.value.get(id);
    const draft={...copy(edit.value),filterLottery:true};
    if(entry)entry.draft=draft;
    else drafts.value.set(id,{base:copy(base),draft});
    return drafts.value.get(id);
  }
  async function save(){
    if(saving.value||!selectionReady.value)return false;
    const id=selected.value, version=selectionVersion(), entry=capture(id);
    if(entry.conflict)return false;
    saving.value=true;
    try{return await submit(id,version,entry);}finally{saving.value=false;}
  }
  async function resolveConflict(useDraft){
    if(!editConflict.value||saving.value||!selectionReady.value)return false;
    const id=selected.value,version=selectionVersion(),entry=capture(id);
    saving.value=true;
    try{
      const latest=await read(id);
      if(!current(id,version))return false;
      if(!useDraft)return saved(id,version,latest);
      const {merged,overlap}=mergeEdits(entry.base,entry.draft,latest);
      if(overlap&&entry.reviewedRevision!==latest.revision){
        entry.conflict='overlap';entry.reviewedRevision=latest.revision;return false;
      }
      base=copy(latest);edit.value=merged;
      drafts.value.set(id,{base:copy(latest),draft:copy(merged)});
      return await submit(id,version,drafts.value.get(id));
    }catch(error){if(current(id,version))tell(error.message);return false;}
    finally{saving.value=false;}
  }
  return {unsavedEdit, editConflict, saving, accept, save, resolveConflict, forget, excluded, lastExcludedId, toggleExclusion};
}
