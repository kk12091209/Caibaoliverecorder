import { computed, ref, onBeforeUnmount, watch, nextTick } from 'vue';

export function usePreviewLayout({state,selected,api,tell,bottomTab}) {
  const enlarged=ref(false),fullscreen=ref(false),fullPanel=ref(false),idle=ref(false);
  const stage=ref(null),height=ref(),resizing=ref(false);
  const mode=computed(()=>fullscreen.value?'full':enlarged.value?'large':'normal');
  const stageSize=computed(()=>{
    const value=height.value===undefined?state.value.previewHeight:height.value;
    if(mode.value==='normal'&&value)return {'--preview-height':'clamp(150px, '+value+'px, 100dvh - 350px)'};
    return {};
  });
  const editorScroll=ref(null),clipPanels=ref(null),viewingClips=ref(false);
  function updateClipView(){
    const pane=editorScroll.value,clips=clipPanels.value;
    if(!enlarged.value||!pane||!clips||fullscreen.value)return;
    viewingClips.value=pane.scrollTop>0&&clips.getBoundingClientRect().top-pane.getBoundingClientRect().top<pane.clientHeight/2;
  }
  async function jumpToClips(){
    const back=viewingClips.value&&bottomTab.value==='clips';
    bottomTab.value='clips';
    await nextTick();
    const pane=editorScroll.value,clips=clipPanels.value;
    if(!pane||!clips)return;
    pane.scrollTop=back?0:pane.scrollTop+clips.getBoundingClientRect().top-pane.getBoundingClientRect().top;
    updateClipView();
  }
  // The player is a fixed sibling of the scroll pane. Route vertical wheel
  // gestures here only in enlarged view, leaving the chat and zoom gestures alone.
  function scrollFromPlayer(event){
    const pane=editorScroll.value;
    if(mode.value!=='large'||!pane||event.ctrlKey||event.metaKey||event.shiftKey||
      !event.deltaY||Math.abs(event.deltaX)>Math.abs(event.deltaY)||event.target.closest('input,textarea,select'))return;
    const unit=event.deltaMode===1?16:event.deltaMode===2?pane.clientHeight:1;
    pane.scrollTop+=event.deltaY*unit;
  }
  watch([mode,selected],()=>{
    viewingClips.value=false;
    if(mode.value==='large')updateClipView();
  },{flush:'post'});

  let idleTimer,drag,pending=Promise.resolve();
  function wake(){
    if(!fullscreen.value)return;
    idle.value=false;
    clearTimeout(idleTimer);
    idleTimer=setTimeout(()=>{idle.value=true;},3000);
  }
  function toggleFull(){
    if(!selected.value)return;
    fullscreen.value=!fullscreen.value;
    fullPanel.value=false;
    clearTimeout(idleTimer);
    idle.value=false;
    wake();
  }
  function exitView(){
    if(fullscreen.value)toggleFull();
    else enlarged.value=false;
  }
  watch(selected,()=>{exitView();enlarged.value=false;});
  function adjust(value){
    const width=stage.value.parentElement.clientWidth-24;
    height.value=Math.round(Math.max(150,Math.min(value,window.innerHeight-350,width*9/16)));
  }
  function remember(value){
    height.value=value;
    pending=pending.then(()=>api('preview-height',{height:value})).catch(error=>tell(error.message));
  }
  function startResize(event){
    if(event.button!==0||drag)return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag={id:event.pointerId,y:event.clientY,height:stage.value.offsetHeight,original:height.value};
    resizing.value=true;
  }
  function moveResize(event){
    if(drag&&drag.id===event.pointerId)adjust(drag.height+event.clientY-drag.y);
  }
  function endResize(event,cancel=false){
    if(!drag||drag.id!==event.pointerId)return;
    if(cancel)height.value=drag.original;
    else if(height.value!==drag.original)remember(height.value);
    drag=null;
    resizing.value=false;
  }
  function resizeBy(delta){
    adjust(stage.value.offsetHeight+delta);
    remember(height.value);
  }
  onBeforeUnmount(()=>clearTimeout(idleTimer));
  return {enlarged,fullscreen,fullPanel,idle,mode,stage,stageSize,resizing,wake,toggleFull,exitView,
    editorScroll,clipPanels,viewingClips,updateClipView,jumpToClips,scrollFromPlayer,
    startResize,moveResize,endResize,resizeBy,resetSize:()=>remember(null)};
}
