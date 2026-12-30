import { ref, computed, watch } from 'vue';
import { ui } from '../shared/ui-copy.js';
import { api } from './api.js';
import { pickExportFolder } from './desktop.js';
import { sumRangeDuration } from './video-time.js';

/** Prepares an export request and manages the directory shared with Settings. */
export function useExportDialog({
  state, selected, selectedRanges, activeSession, edit, editor, selectionReady, modal, modalBusy, tell, refresh, closeContext
}) {
  const exportMode=ref('dual'),exportGifts=ref(false),exportSC=ref(false);
  const exportDirectory=ref(''),savedExportDirectory=ref('');
  const exportScope=ref('clips'),exportTarget=ref(null),exportRanges=ref([]),exportExcluded=ref(0);
  const exportForecast=ref(null);
  // Do not delay the confirmation path, and do not attach a late reply
  // to a different recording or a reopened export dialog.
  watch([modal,exportTarget,exportScope],([visible,target,scope],_,onCleanup)=>{
    exportForecast.value=null;
    if(visible!=='export'||scope!=='full'||!target?.id)return;
    const controller=new AbortController();
    let retry;
    onCleanup(()=>{controller.abort();clearTimeout(retry);});
    const load=async second=>{
      try{
        const data=await api('sessions/'+target.id+'/export-forecast',undefined,
          {signal:AbortSignal.any([controller.signal,AbortSignal.timeout(5000)])});
        if(controller.signal.aborted||exportTarget.value!==target||modal.value!=='export')return;
        exportForecast.value=data;
        if(data.pending&&!second)retry=setTimeout(()=>load(true),1200);
      }catch{ /* The exporter independently verifies its final snapshot. */ }
    };
    void load(false);
  });
  const versionDescription=computed(()=>({clean:ui.workbench.选项一个纯净版MP4,danmaku:ui.workbench.选项一个弹幕版MP4,dual:ui.workbench.纯净版和弹幕版两个MP4})[exportMode.value]);
  const exportSession=computed(()=>state.value.sessions.find(s=>s.id===exportTarget.value?.id));
  const exportCategory=computed(()=>exportScope.value==='full'?'完整素材':'导出片段');
  const exportDuration=computed(()=>exportScope.value==='full'?(exportSession.value?.duration||0):sumRangeDuration(exportRanges.value));
  const changedEdit='剪辑已更改，请关闭此对话框，核对最新内容后重新导出。';
  const exportBlock=computed(()=>{
    if(!exportSession.value)return ui.workbench.素材已被删除无法导出;
    if(exportScope.value==='full'){
      const reason=fullExportBlock(exportSession.value);
      if(reason)return reason;
    }else if(!exportRanges.value.length)return ui.workbench.请先勾选至少一个选段;
    if(exportMode.value==='clean')return '';
    const target=exportTarget.value;
    if(editor.hasUnsavedEdit(target.id))return '这份素材有未保存的修改。请关闭此对话框，先重试保存或处理冲突。';
    if(target.error)return target.error;
    if(!Number.isSafeInteger(target.revision))return '正在核对剪辑版本…';
    if(selected.value===target.id&&selectionReady.value&&target.revision!==edit.value.revision)return changedEdit;
    return '';
  });

  function fullExportBlock(session){return session.status!=='finished'?ui.workbench.录制或整理完成后才能导出完整素材:!(session.duration>0)?ui.workbench.这份素材暂时没有可导出的画面:'';}
  function applyGiftDefaults(){exportGifts.value=state.value.giftStyle?.export===true;exportSC.value=state.value.giftStyle?.scExport===true;}
  function showExport(session,scope,ranges,revision){
    exportScope.value=scope;
    exportTarget.value={id:session.id,title:session.title,revision};
    exportRanges.value=ranges;
    exportExcluded.value=scope==='clips'?edit.value.excluded.length:0;
    exportMode.value='dual';
    applyGiftDefaults();
    exportDirectory.value=state.value.paths?.exports||'';
    modal.value='export';
  }
  function openExport(){
    if(!selected.value||!selectedRanges.value.length){tell(ui.workbench.请先勾选至少一个选段);return;}
    const ranges=selectedRanges.value.map(({start,end})=>({start,end}));
    showExport({id:selected.value,title:activeSession.value?.title},'clips',ranges,edit.value.revision);
  }
  async function openFullExport(session){
    const latest=state.value.sessions.find(s=>s.id===session.id);
    const blocked=latest?fullExportBlock(latest):ui.workbench.素材已被删除;
    if(blocked){tell(blocked);return;}
    closeContext();
    const current=selected.value===latest.id&&selectionReady.value;
    showExport(latest,'full',[],current?edit.value.revision:undefined);
    // The library menu can target a different recording. Bind the response
    // to this dialog only, even if the user closes it and opens another one.
    const target=exportTarget.value;
    if(current||editor.hasUnsavedEdit(target.id))return;
    try{
      const detail=await api('sessions/'+target.id,undefined,{signal:AbortSignal.timeout(8000)});
      target.revision=detail.edit.revision;
    }catch{target.error='暂时无法核对剪辑版本，请关闭此对话框后重试。';}
  }
  async function browseFolder(){try{const value=await pickExportFolder(exportDirectory.value);if(!value)return;exportDirectory.value=value;if(modal.value==='settings')await commitExportDirectory();}catch(e){tell(e.message);}}
  async function commitExportDirectory(){if(modal.value!=='settings'||modalBusy.value)return;const value=exportDirectory.value.trim();if(!value){if(exportDirectory.value!==savedExportDirectory.value)tell(ui.workbench.请填写导出文件夹的完整路径);return;}if(value===savedExportDirectory.value)return;modalBusy.value=true;try{const result=await api('settings',{exportDirectory:value});const saved=result.paths?.exports||value;savedExportDirectory.value=saved;exportDirectory.value=saved;await refresh();tell(ui.workbench.默认导出文件夹已保存,'success');}catch(e){tell(e.message);}finally{modalBusy.value=false;}}
  async function openFolder(input){try{await api('folders/open',input);}catch(e){tell(e.message);}}
  async function exportClip(){
    if(modalBusy.value||editor.saving.value)return;
    if(exportBlock.value){tell(exportBlock.value);return;}
    const target=exportTarget.value,scope=exportScope.value,mode=exportMode.value;
    modalBusy.value=true;
    try{
      const result=await api('sessions/'+target.id+'/export',{
        scope,mode,giftsEnabled:mode!=='clean'&&exportGifts.value,superChatEnabled:mode!=='clean'&&exportSC.value,
        ...(scope==='clips'?{ranges:exportRanges.value}:{}),
        ...(mode!=='clean'?{expectedRevision:target.revision}:{}),
        exportDirectory:exportDirectory.value
      });
      modal.value='';
      tell(scope==='full'?ui.workbench.完整素材已加入导出队列:ui.workbench.导出任务已创建(result.jobs?.length??1),'success');
      await refresh();
    }catch(e){
      if(e.status===409&&mode!=='clean'){
        target.error=changedEdit;
        await refresh();
      }else tell(e.message);
    }finally{modalBusy.value=false;}
  }
  return {
    exportMode, exportForecast, exportGifts, exportSC, exportDirectory, savedExportDirectory, exportScope, exportTarget,
    exportRanges, exportExcluded, versionDescription, exportCategory, exportDuration, exportBlock,
    fullExportBlock, openExport, openFullExport, browseFolder, commitExportDirectory, openFolder, exportClip
  };
}
