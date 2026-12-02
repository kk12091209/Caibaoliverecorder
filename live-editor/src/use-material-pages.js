import {computed,ref} from 'vue';

// Older pages may outlive a deletion that started and finished between two pushes.
export function useMaterialPages({state,api,onError,onReloaded}) {
  const older=ref([]), loadingOlder=ref(false), noMoreSessions=ref(false);
  let cursor, pageCount=0, requestedPages=0, generation=0, version, controller, reloading=false;
  const materialSessions=computed(()=>{
    const seen=physicallyCleaningIds(state.value);
    return [...state.value.sessions,...older.value].filter(item=>{
      if(seen.has(item.id))return false;
      seen.add(item.id);
      return true;
    });
  });
  async function fetchPages(count) {
    const current=generation, signal=(controller=new AbortController()).signal;
    loadingOlder.value=true;
    try{
      for(let page=0;page<count&&!noMoreSessions.value;page++){
        const before=cursor||state.value.sessions.at(-1);
        if(!before)break;
        const query=new URLSearchParams({before:before.created,id:before.id});
        const result=await api('sessions?'+query,undefined,{signal});
        if(current!==generation||result.materialListVersion!==version)return;
        older.value.push(...result.sessions);
        cursor=result.sessions.at(-1)||before;
        pageCount++;
        noMoreSessions.value=result.sessions.length<200;
      }
      if(reloading)onReloaded();
    }catch(error){if(!signal.aborted)onError(error.message);}
    finally{if(current===generation){loadingOlder.value=false;reloading=false;}}
  }
  function acceptState(value) {
    if(version!==value.materialListVersion){
      version=value.materialListVersion;
      generation++;controller?.abort();older.value=[];cursor=null;pageCount=0;
      loadingOlder.value=false;noMoreSessions.value=false;reloading=!!requestedPages;
      if(reloading)void fetchPages(requestedPages);
    }
    const removed=physicallyCleaningIds(value);
    if(removed.size && older.value.some(item=>removed.has(item.id)))older.value=older.value.filter(item=>!removed.has(item.id));
    return reloading;
  }
  function loadOlderSessions(){
    if(loadingOlder.value||noMoreSessions.value)return;
    requestedPages=pageCount+1;
    return fetchPages(1);
  }
  function forget(id){older.value=older.value.filter(item=>item.id!==id);}
  function close(){generation++;controller?.abort();}
  return {materialSessions,loadingOlder,noMoreSessions,acceptState,loadOlderSessions,forget,close};
}

function physicallyCleaningIds(state) {
  return new Set((state.pendingCleanup||[]).filter(item=>!item.waitingForPublication).map(item=>item.id));
}
