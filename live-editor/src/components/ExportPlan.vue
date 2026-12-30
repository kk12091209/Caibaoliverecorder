<script setup>
import {computed} from 'vue';

const props=defineProps({plan:Object,mode:String,scope:String,changed:Boolean});
const ratio=computed(()=>props.plan?.duration>0&&props.plan.candidate>0?
  Math.min(100,Math.round(1000*props.plan.candidate/props.plan.duration)/10):0);
const estimate=computed(()=>!props.changed&&props.plan?.estimates?.[props.mode]);
const video=computed(()=>{
  if(props.scope==='clips')return '按选段边界处理画面';
  if(props.plan?.video==='copy')return '预计直接封装';
  if(props.plan?.video==='partial')return '尝试局部重画约 '+Math.ceil(props.plan.redraw)+' 秒，拼接校验失败时将完整重编码';
  if(props.plan?.video==='encode')return '需重编码 · '+props.plan.videoReason;
  return '导出时核对原片';
});
const sound=computed(()=>props.scope==='clips'?'按选段校准':
  ({none:'无音轨',copy:'预计直接复用',encode:'需处理 · '+props.plan?.audioReason,
    check:'时间戳需核对，可能重新处理'})[props.plan?.audio]||'导出时核对音轨');
const seconds=n=>n<60?n+' 秒':Math.floor(n/60)+' 分'+(n%60?' '+n%60+' 秒':'');
</script>

<template>
  <div class="export-plan" role="status" aria-live="polite">
    <div v-if="mode!=='danmaku'" :class="{caution:plan?.video==='encode'}">
      <span>纯净版</span><strong>{{ video }}</strong>
    </div>
    <div v-if="mode!=='clean'">
      <span>弹幕版</span><strong>{{ scope==='full'&&ratio>0?'已有缓存覆盖约 '+ratio+'%，导出时核验可用范围':'导出时核对可复用画面' }}</strong>
    </div>
    <div><span>音频</span><strong>{{ sound }}</strong></div>
    <small v-if="estimate">预计 {{ seconds(estimate.low) }} 至 {{ seconds(estimate.high) }} · 参考本机 {{ estimate.samples }} 次相似导出</small>
    <small v-else-if="mode==='dual'&&plan?.video==='encode'">弹幕缓存仅用于弹幕版，纯净版需要单独编码。</small>
  </div>
</template>

<style scoped>
.export-plan {display:grid;gap:5px;margin:12px 0;padding:11px 13px;border-radius:var(--radius-control);background:var(--hover);color:var(--text);font-size:12px;line-height:1.5;}
.export-plan div {display:grid;grid-template-columns:4em 1fr;align-items:baseline;gap:6px;}
.export-plan span,.export-plan small {color:var(--muted);font-size:12px;}
.export-plan strong {font-weight:500;overflow-wrap:anywhere;}
.export-plan .caution strong {color:var(--rose);font-weight:600;}
.export-plan small {border-top:1px solid var(--line);padding-top:6px;margin-top:2px;}
</style>
