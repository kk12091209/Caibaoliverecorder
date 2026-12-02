<script setup>
import {nextTick, ref, watch} from 'vue';
import {ui} from '../../shared/ui-copy.js';

const props=defineProps({item:{type:Object,required:true}, stages:Set, busy:Boolean});
const emit=defineEmits(['cancel','abandon']);
const copy=ui.workbench;
const confirming=ref(false),cancelButton=ref(null),abandonButton=ref(null);

watch(()=>props.item.publicationNeedsAttention,needs=>{if(!needs)confirming.value=false;});
async function askToAbandon(){
  confirming.value=true;
  await nextTick();
  cancelButton.value?.focus();
}
async function keepWaiting(){
  confirming.value=false;
  await nextTick();
  abandonButton.value?.focus();
}
function abandon(){
  if(!confirming.value || !props.item.publicationNeedsAttention || props.busy)return;
  confirming.value=false;
  emit('abandon');
}
</script>

<template>
  <div class="cleanup-row">
    <div>
      <strong>{{ item.title }}</strong><small><slot/></small>
      <p role="status">{{ copy.投稿结束后清理 }}</p>
      <p v-for="stage in stages" :key="stage" class="muted">{{ stage }}</p>
      <p v-if="item.purge_error && (!stages?.size || item.publicationNeedsAttention)" :class="item.publicationNeedsAttention?'cleanup-error':'muted'">{{ item.purge_error }}</p>
      <button v-if="item.publicationNeedsAttention" ref="abandonButton" type="button" class="text-button"
        :aria-expanded="confirming" :disabled="busy" @click="askToAbandon">{{ copy.放弃投稿并清理 }}</button>
    </div>
    <button type="button" class="button small" :disabled="busy" @click="emit('cancel')">{{ copy.撤回自动清理 }}</button>
  </div>
  <div v-if="confirming" class="setting-info" role="alertdialog" :aria-label="copy.放弃投稿并清理"
    :aria-describedby="'abandon-publication-'+item.id" @keydown.esc.prevent.stop="keepWaiting">
    <p :id="'abandon-publication-'+item.id">{{ copy.放弃本场投稿说明(item.title) }}</p>
    <div class="confirm-actions">
      <button ref="cancelButton" type="button" class="button small" @click="keepWaiting">{{ ui.common.取消 }}</button>
      <button type="button" class="button small danger" :disabled="busy" @click="abandon">{{ copy.确认放弃投稿并清理 }}</button>
    </div>
  </div>
</template>
