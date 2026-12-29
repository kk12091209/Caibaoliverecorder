<script setup>
import { ui } from '../../shared/ui-copy.js';

import { computed, ref } from 'vue';
import { Download, RefreshCw, LoaderCircle } from 'lucide-vue-next';
import { api } from '../api.js';
import { isDesktop } from '../desktop.js';
const props=defineProps({ state:Object });
const emit=defineEmits(['changed']);
const busy=ref(false),message=ref(''),error=ref('');
const betaVisible=ref(false);
let versionClicks=0,lastVersionClick=0;
function revealBeta(){
  if(betaVisible.value)return;
  const now=performance.now();
  versionClicks=now-lastVersionClick>2000?1:versionClicks+1;
  lastVersionClick=now;
  if(versionClicks===10)betaVisible.value=true;
}
const update=computed(()=>props.state||{});
const working=computed(()=>busy.value||['checking','downloading','installing'].includes(update.value.status));
const percent=computed(()=>Math.min(100,Math.floor((update.value.received||0)/(update.value.candidate?.size||1)*100)));
const status=computed(()=>({idle:ui.updates.启动后会自动检查也可手动检查,checking:ui.updates.正在检查更新,current:ui.updates.已是最新版本,incomplete:ui.updates.测试版检查未完成,available:ui.updates.发现可用更新,downloading:ui.updates.正在下载安装包,ready:ui.updates.安装包已下载并通过校验,installing:ui.updates.正在准备安装完成后自动重新打开,error:ui.updates.暂时无法检查更新})[update.value.status]||ui.updates.正在连接更新服务);
async function action(name,input={}){
  if(busy.value)return;busy.value=true;error.value='';message.value='';
  try{emit('changed',await api('updates/'+name,input));}catch(e){error.value=e.message;}finally{busy.value=false;}
}
function changeBeta(event){
  const betaEnabled=event.target.checked;
  event.target.checked=update.value.betaEnabled===true;
  return action('channel',{betaEnabled});
}
</script>

<template>
  <section class="settings-group-static update-settings" aria-labelledby="settings-updates-title">
    <div class="update-heading"><h3 id="settings-updates-title" tabindex="-1">{{ ui.updates.版本更新 }}</h3><button v-if="update.current?.version" type="button" class="text-button update-version" @click="revealBeta">{{ ui.updates.当前 }} {{ update.current.version }}<template v-if="update.current.channel==='beta'||update.current.version.includes('-beta.')"> · {{ ui.updates.测试版 }}</template><template v-else-if="update.current.channel==='stable'"> · {{ ui.updates.正式版 }}</template></button></div>
    <p v-if="update.current?.buildId" class="muted">{{ ui.updates.构建编号 }} {{ update.current.buildId }}</p>
    <label class="checkbox"><input type="checkbox" :checked="update.enabled!==false" :disabled="busy" @change="action('settings',{enabled:$event.target.checked})"/>{{ ui.updates.自动检查更新并提醒 }}</label>
    <p class="muted">{{ ui.updates.发现新版本时提醒不中断录制或导出 }}</p>
    <label v-if="betaVisible||update.betaEnabled" class="checkbox beta-update-toggle"><input type="checkbox" :checked="update.betaEnabled===true" :disabled="busy||update.status==='installing'||(update.status==='downloading'&&!update.candidate?.prerelease)" @change="changeBeta"/>{{ ui.updates.接收测试版本 }}</label>
    <div class="update-actions"><button class="button small" :disabled="working" @click="action('check')"><LoaderCircle v-if="update.status==='checking'" class="spin" :size="14"/><RefreshCw v-else :size="14"/>{{ ui.updates.检查更新 }}</button><small v-if="update.checkedAt">{{ ui.updates.上次检查 }} {{ new Date(update.checkedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}) }}</small></div>
    <p v-if="update.status!=='idle'" role="status">{{ status }}</p>
    <p v-if="update.checkNotice" class="muted" role="status">{{ update.checkNotice }}</p>
    <div v-if="update.candidate" class="update-available">
      <strong>{{ update.candidate.version }}<template v-if="update.candidate.prerelease"> · {{ ui.updates.测试版 }}</template></strong>
      <p v-if="update.ignored" class="muted">{{ ui.updates.延后更新提醒说明 }}</p>
      <ul><li v-for="(note,index) in update.candidate.notes" :key="index">{{ note }}</li></ul>
      <p v-if="update.candidate.incremental" class="muted">{{ ui.updates.增量更新 }} · {{ ui.updates.完整安装包 }} {{ (update.candidate.fullSize/1048576).toFixed(1) }} MB</p>
      <template v-if="update.status==='downloading'"><progress :value="update.received" :max="update.candidate.size" :aria-label="ui.updates.更新下载进度"/><p>{{ percent }}% · {{ (update.received/1048576).toFixed(1) }} / {{ (update.candidate.size/1048576).toFixed(1) }} MB</p><button class="button small" :disabled="busy" @click="action('cancel')">{{ ui.updates.取消下载 }}</button></template>
      <div v-else class="update-actions">
        <button v-if="update.status==='ready'" class="button primary small" :disabled="working||update.autoInstall||!isDesktop" @click="action('apply')"><Download :size="14"/>{{ update.autoInstall?ui.updates.等待空闲时更新:ui.updates.更新并重启 }}</button>
        <button v-else class="button primary small" :disabled="working" @click="action('download',{key:update.candidate.key,autoInstall:isDesktop})"><Download :size="14"/>{{ isDesktop?ui.updates.更新并重启:ui.updates.下载更新 }}（{{ (update.candidate.size/1048576).toFixed(1) }} MB）</button>
        <button v-if="update.autoInstall" class="button subtle small" :disabled="busy" @click="action('cancel')">{{ ui.updates.取消自动更新 }}</button><button v-else class="button subtle small" :disabled="working" @click="action('defer')">{{ ui.updates.稍后提醒 }}</button>
      </div>
      <p v-if="update.status==='ready'" class="muted">{{ ui.updates.空闲时自动安装并重启录像和设置保留 }}</p>
      <p v-if="update.status==='ready'&&update.installBlocked" class="inline-warning">{{ update.installBlocked }}</p>
      <p v-if="update.status==='ready'&&!isDesktop" class="muted">{{ ui.updates.请回到桌面应用打开安装包 }}</p>
    </div>
    <p v-if="error||update.error" class="inline-warning" role="alert">{{ error||update.error }}</p>
    <p v-if="update.retryAt" class="muted" role="status">{{ ui.updates.更新服务预计在 }} {{ new Date(update.retryAt).toLocaleString() }} {{ ui.updates.后允许重试 }}</p>
    <p v-if="message" role="status">{{ message }}</p>
    <button v-if="update.hasCache" class="text-button" :disabled="working" @click="action('clear')">{{ ui.updates.清理已下载的安装包 }}</button>
  </section>
</template>

<style scoped>
.update-settings{color:var(--text);font-size:13px;}
.update-heading{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:10px;}
.update-heading .update-version{color:var(--accent-dark);font-weight:600;font-size:13px}
.update-settings .checkbox{margin-top:8px;display:flex}
.update-settings .checkbox + .muted{margin:4px 0 4px 23px}
.update-actions small{color:var(--muted);font-size:12px;}
.update-settings .update-actions{margin-top:18px}
.update-settings .update-actions + p{margin:9px 0 0}
.update-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:10px;}
.beta-update-toggle{margin-top:10px;}
.update-available{border-top:1px solid var(--line);padding-top:14px;margin-top:12px;}
.update-available ul{padding-left:18px;line-height:1.7;margin:10px 0;overflow-wrap:anywhere;}
progress{display:block;width:100%;height:10px;accent-color:var(--accent);margin:14px 0;}
</style>
