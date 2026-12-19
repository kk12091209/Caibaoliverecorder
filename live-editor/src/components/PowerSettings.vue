<script setup>
import { ui } from '../../shared/ui-copy.js';

import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { RefreshCw, ExternalLink, LoaderCircle } from 'lucide-vue-next';
import { changeClosedLidGuard, getPowerStatus, openPowerSettings } from '../desktop.js';

const props=defineProps({active:Boolean});
const status=ref(null),checking=ref(false),opening=ref(false),error=ref(''),message=ref(''),guide=ref(false);
const guardError=ref(''),guardBusy=ref(false);
let disposed=false,checkId=0;
const visible=ref(!document.hidden);
const guardState=computed(()=>status.value?.closedLid);
const guardAvailable=computed(()=>guardState.value?.available===true || guardState.value?.pilot===true);
const guardEnabled=computed(()=>guardState.value?.enabled===true);
const guardActive=computed(()=>guardState.value?.watching===true);
const guardNeedsRestore=computed(()=>['restoring','unconfirmed'].includes(guardState.value?.phase));
const showsGuard=computed(()=>guardState.value&&(status.value?.lid!=='not-applicable'||guardState.value.pilot));
const guardHint = computed(() => {
  const strategy = guardState.value;
  if (!strategy?.available || !guardEnabled.value || guardNeedsRestore.value) return '';
  if (guardActive.value) return ui.power.合盖保护已生效;
  if (strategy.needsActivation) return ui.power.监控任务待确认保护;
  return strategy.eligible ? ui.power.合盖保护等待条件 : ui.power.暂无监控任务可以休眠;
});
const systemSleep=computed(()=>({
  enabled:{label:ui.power.已开启,detail:ui.power.系统防休眠已开启说明,tone:'good'},
  disabled:{label:ui.power.已关闭,detail:ui.power.系统防休眠已关闭说明,tone:'warning'},
  unknown:{label:ui.power.无法确认,detail:ui.power.系统睡眠设置读取失败,tone:'warning'}
}[status.value?.systemSleepAC]||{label:checking.value?ui.power.检测中:ui.power.未检测,detail:ui.power.读取系统保存的接电睡眠设置}));
const checkedTime=computed(()=>{const date=new Date(status.value?.checkedAt);return Number.isNaN(date.getTime())?'':date.toLocaleTimeString('zh-CN',{hour12:false});});
const protection=computed(()=>({
  active:{label:ui.power.保护已申请,detail:ui.power.应用防休眠已申请说明,tone:'good'},
  standby:{label:ui.power.自动待命,detail:ui.power.应用防休眠待命说明},
  inactive:{label:ui.power.申请未成功,detail:ui.power.应用防休眠申请失败,tone:'warning'},
  unknown:{label:ui.power.无法确认,detail:ui.power.应用防休眠无法确认,tone:'warning'}
}[status.value?.protection]||{label:checking.value?ui.power.检测中:ui.power.未检测,detail:ui.power.应用保护检测说明}));
function invalidateCheck(){checkId++;checking.value=false;}
async function refresh(){
  if(disposed||!props.active||document.hidden||checking.value||guardBusy.value)return;
  const id=++checkId;
  checking.value=true;
  try{
    const value=await getPowerStatus();if(disposed||id!==checkId)return;
    if(value?.version!==2||!['enabled','disabled','unknown'].includes(value.systemSleepAC)||!['active','standby','inactive','unknown'].includes(value.protection)||!['enabled','disabled','not-applicable','unknown'].includes(value.lid))throw new Error(ui.power.桌面睡眠状态不完整);
    status.value=value;error.value='';
  }catch(e){if(!disposed&&id===checkId){status.value=null;error.value=e.message;}}
  finally{if(!disposed&&id===checkId)checking.value=false;}
}
async function commandGuard(command){
  if(guardBusy.value)return;
  invalidateCheck();
  guardBusy.value=true;guardError.value='';
  try{
    const state=await changeClosedLidGuard(command);
    if(!disposed&&status.value)status.value={...status.value,closedLid:state};
  }catch(error){
    if(!disposed)guardError.value=error.message;
  }finally{
    if(!disposed){guardBusy.value=false;void refresh();}
  }
}
async function openSettings(){
  if(opening.value)return;opening.value=true;message.value='';
  try{await openPowerSettings();if(!disposed)message.value=ui.power.系统设置已打开返回后自动检测;}
  catch(e){if(!disposed)message.value=e.message;}
  finally{if(!disposed)opening.value=false;}
}
function updateVisibility(){visible.value=!document.hidden;}
onMounted(()=>document.addEventListener('visibilitychange',updateVisibility));
onBeforeUnmount(()=>{disposed=true;document.removeEventListener('visibilitychange',updateVisibility);});
// Keep the component and any pending command alive while another settings tab is open.
watch(()=>props.active && visible.value,(active,previous,onCleanup)=>{
  if(!active)return;
  void refresh();
  const timer=setInterval(refresh,5000);
  window.addEventListener('focus',refresh);
  onCleanup(()=>{
    clearInterval(timer);
    window.removeEventListener('focus',refresh);
    invalidateCheck();
  });
},{immediate:true});
</script>

<template>
  <section id="settings-recording-power" class="power-settings" tabindex="-1" :aria-label="ui.power.录制与休眠">
    <div class="power-heading"><strong>{{ ui.power.录制与休眠 }}</strong><button class="button small" :disabled="checking" @click="refresh"><LoaderCircle v-if="checking" class="spin" :size="14"/><RefreshCw v-else :size="14"/>{{ ui.power.重新检测 }}</button></div>
    <div class="power-row" :aria-label="ui.power.系统接电睡眠设置"><div><strong>{{ ui.power.接电时防止自动睡眠 }}</strong><p>{{ systemSleep.detail }}</p></div><span class="power-badge" :class="systemSleep.tone" role="status">{{ systemSleep.label }}</span></div>
    <div class="power-row" :aria-label="ui.power.自动休眠保护"><div><strong>{{ ui.power.本应用的录制防休眠 }}</strong><p>{{ protection.detail }}</p></div><span class="power-badge" :class="protection.tone" role="status">{{ protection.label }}</span></div>
    <div v-if="showsGuard" class="power-row" :aria-label="ui.power.防休眠电源策略">
      <div>
        <strong>{{ ui.power.防休眠电源策略 }}</strong>
        <p v-if="guardAvailable">
          {{ guardState.onAC===true?'已接电':guardState.onAC===false?'未接电':'供电待确认' }}<template v-if="guardState.battery!=null"> · 电量 {{ guardState.battery }}%</template>
        </p>
        <p v-else>{{ ui.power.电源策略不可用说明 }}</p>
        <p v-if="guardHint">{{ guardHint }}</p>
        <p v-if="guardActive&&guardState.waiting>0&&guardState.listening===0" class="inline-warning" role="status">开播监听正在重连，录播机会补查直播状态。</p>
        <p v-if="guardState.notice" role="status">{{ guardState.notice }}</p>
        <p v-if="guardError" class="inline-warning" role="alert">{{ guardError }}</p>
        <div v-if="guardState.available && !guardState.pilot" class="guard-actions">
          <button v-if="!guardEnabled" type="button" class="button small" :disabled="guardBusy" @click="commandGuard('enable')">{{ ui.power.开启策略 }}</button>
          <template v-else>
            <button v-if="guardState.needsActivation" type="button" class="button small primary" :disabled="guardBusy" @click="commandGuard('start')">{{ ui.power.启动合盖保护 }}</button>
            <button type="button" class="button small" :disabled="guardBusy" @click="commandGuard('stop')">{{ ui.power.关闭策略 }}</button>
          </template>
        </div>
      </div>
      <span v-if="!guardAvailable" class="power-badge warning" role="status">{{ ui.power.不可用 }}</span>
      <span v-else class="power-badge" :class="{good:guardEnabled && !guardNeedsRestore,warning:guardNeedsRestore}" role="status">{{ guardEnabled ? ui.power.已开启 : ui.power.已关闭 }}</span>
    </div>
    <p v-if="error" class="inline-warning" role="alert">{{ error }}</p>
    <div class="power-links">
      <button class="text-button power-guide-button" :aria-expanded="guide" aria-controls="power-guide" @click="guide=!guide">{{ guide?ui.power.收起设置指引:ui.power.如何设置避免录制中断 }}</button>
      <small v-if="checkedTime" class="power-footnote">{{ ui.power.最近检测 }} {{ checkedTime }}</small>
    </div>
    <div v-if="guide" id="power-guide" class="power-guide">
      <p><strong>{{ ui.power.熄屏后继续运行 }}</strong></p>
      <p v-if="status?.lid==='not-applicable'">{{ ui.power.台式机电源指引 }}</p>
      <p v-else>{{ ui.power.笔记本电源指引 }}</p>
      <template v-if="showsGuard">
        <p><strong>{{ ui.power.合盖待播和录制 }}</strong></p>
        <p v-if="guardState.available">{{ ui.power.合盖前开启策略说明 }}</p>
        <p v-else>{{ ui.power.电源策略不可用说明 }}</p>
        <p v-if="guardState.available">{{ ui.power.电源策略耗电说明 }}</p>
        <p>{{ ui.power.电源策略恢复休眠说明 }}</p>
      </template>
      <button class="button small" :disabled="opening" @click="openSettings"><LoaderCircle v-if="opening" class="spin" :size="14"/><ExternalLink v-else :size="14"/>{{ ui.power.打开系统电源设置 }}</button>
      <p v-if="message" role="status">{{ message }}</p>
    </div>
  </section>
</template>

<style scoped>
.power-settings{border:1px solid var(--line);border-radius:var(--radius-card);padding:14px;margin:16px 0;font-size:13px;color:var(--text);}
.power-heading,.power-row{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;}
.power-heading{align-items:center;flex-wrap:wrap;margin-bottom:4px;font-size:15px;}
.power-row{padding:12px 0;border-bottom:1px solid var(--line);}
.power-row>div{min-width:0;flex:1;}.power-row p,.power-guide p{margin:4px 0 0;line-height:1.65;overflow-wrap:anywhere;}.power-row p,.power-footnote{color:var(--muted);}
.power-badge{flex-shrink:0;font-size:12px;border:1px solid var(--line);border-radius:999px;padding:3px 10px;white-space:nowrap;}
.power-badge.good{color:var(--power-ok-ink);background:var(--power-ok-surface);border-color:var(--power-ok-edge);}.power-badge.warning{color:var(--power-warning-ink);background:var(--power-warning-surface);border-color:var(--power-warning-edge);}
.power-links{margin:14px 0 0;display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}.power-guide{margin-top:12px}.power-guide{padding:0 0 12px;}.power-footnote{display:block;font-size:12px;line-height:1.6;}
.guard-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:10px 0 0}
@media(max-width:480px){.power-row{flex-wrap:wrap;}.power-row>div{flex-basis:100%;}.power-heading .button{font-size:12px;}}
</style>
