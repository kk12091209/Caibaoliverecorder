import {computed,nextTick,ref,watch,onScopeDispose} from 'vue';
import {backgroundSummary,writerStatus} from './studio-state.js';

export function useStudioDock({state,connected,selected,activeSession,detail,mode,roomExpanded,
  choose,selectedPreparation,selectedLivePreparation,bottomTab,editorScroll,clipPanels,myJobs,closeContext}) {
  const tasksOpen=ref(false),pinned=ref(''),peek=ref(''),posters=ref({});
  const pane=computed(()=>mode.value==='normal'?(pinned.value||peek.value):'');
  const canPeek=()=>!selected.value&&!pinned.value&&mode.value==='normal';
  let hoverTimer;
  function cancelHover(){clearTimeout(hoverTimer);}
  function dismissPeek(){
    cancelHover();
    peek.value='';
  }
  function previewLibrary(which,event){
    if(event.pointerType!=='mouse'||event.buttons||!canPeek())return;
    cancelHover();
    // Skip a button crossed in transit. Once open, move directly between lists.
    if(peek.value)peek.value=which;
    else hoverTimer=setTimeout(()=>{if(canPeek())peek.value=which;},90);
  }
  function leaveLibrary(event){
    if(event.pointerType!=='mouse'||!canPeek())return;
    cancelHover();
    // Give the pointer time to cross the gap from a rail button to the list.
    if(peek.value)hoverTimer=setTimeout(dismissPeek,160);
  }
  function pinLibrary(which){
    dismissPeek();
    pinned.value=which;
  }
  onScopeDispose(cancelHover);
  watch(mode,dismissPeek,{flush:'sync'});
  const liveSummary=computed(()=>{
    const entry=selectedPreparation.value;
    const settings=state.value.preparation;
    if(settings?.enabled===false&&['queued','waiting'].includes(entry?.status))return null;
    const sources=detail.value?.sources;
    return backgroundSummary(activeSession.value,entry,settings?.live,
      selectedLivePreparation.value,sources?.length===1&&sources[0].start===0);
  });
  const writer=computed(()=>writerStatus(activeSession.value,state.value.preparation?.live,connected.value));
  function rememberPoster(id,url){
    if(id!==selected.value)return;
    const recent=Object.entries(posters.value).filter(([key])=>key!==id).slice(-11);
    posters.value=Object.fromEntries([...recent,[id,url]]);
  }
  function closeLibrary(){
    const trigger=document.querySelector('.rail-library [aria-expanded="true"]');
    pinLibrary('');
    trigger?.focus({preventScroll:true});
  }
  function toggleLibrary(which){
    closeContext();
    if(pinned.value===which)closeLibrary();
    else pinLibrary(which);
  }
  async function openRoom(anchor,session){
    if(session&&session.id!==selected.value)return choose(session.id);
    closeContext();
    pinLibrary('rooms');
    await nextTick();
    if(pane.value!=='rooms')return;
    const target=Array.from(document.querySelectorAll('#room-panel [data-anchor-key]'))
      .find(el=>el.dataset.anchorKey===anchor.key);
    target?.querySelector('.anchor-menu-trigger')?.focus({preventScroll:true});
    target?.scrollIntoView({block:'nearest'});
  }
  async function addMonitor(){
    closeContext();
    pinLibrary('rooms');
    roomExpanded.value=true;
    await nextTick();
    if(pane.value==='rooms')document.querySelector('#room-panel .room-link input')?.focus();
  }
  async function toggleTasks(tab){
    if(!tab&&tasksOpen.value){
      tasksOpen.value=false;
      if(editorScroll.value)editorScroll.value.scrollTop=0;
      return;
    }
    bottomTab.value=tab||(myJobs.value.length?'jobs':'clips');
    tasksOpen.value=true;
    await nextTick();
    const container=editorScroll.value,section=clipPanels.value?.parentElement;
    if(container&&section)container.scrollTop+=section.getBoundingClientRect().top-container.getBoundingClientRect().top;
  }
  watch(selected,()=>{
    pinLibrary('');
    tasksOpen.value=false;
    if(editorScroll.value)editorScroll.value.scrollTop=0;
  },{flush:'sync'});
  watch(()=>state.value.sessions,sessions=>{
    for(const id of Object.keys(posters.value)){
      if(!sessions.some(s=>s.id===id))delete posters.value[id];
    }
  });
  watch(bottomTab,tab=>{if(tab==='jobs')tasksOpen.value=true;});
  return {pane,pinned,previewLibrary,leaveLibrary,cancelHover,dismissPeek,pinLibrary,tasksOpen,writer,liveSummary,posters,rememberPoster,
    toggleLibrary,closeLibrary,openRoom,addMonitor,toggleTasks};
}
