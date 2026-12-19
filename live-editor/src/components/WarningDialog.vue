<script setup>
import {ref,onMounted,onBeforeUnmount} from 'vue';
import {cycleDialogTab} from '../dialog-focus.js';

const props=defineProps({
  prefix:String,title:String,description:String,note:String,
  actionText:String,dismissText:String,busy:Boolean,error:String
});
const emit=defineEmits(['acknowledge']);
const dialog=ref(null),acknowledge=ref(null);
const previousFocus=document.activeElement;
onMounted(()=>acknowledge.value?.focus());
onBeforeUnmount(()=>{if(previousFocus?.isConnected)previousFocus.focus();});
function onKey(event){
  if(event.key==='Escape'){
    event.preventDefault();
    if(!props.busy)emit('acknowledge',false);
    return;
  }
  cycleDialogTab(event,dialog.value);
}
</script>

<template>
  <div class="modal-backdrop" :class="prefix+'-backdrop'" @keydown.stop="onKey">
    <section ref="dialog" class="modal" :class="prefix" role="alertdialog" aria-modal="true"
      :aria-labelledby="prefix+'-title'" :aria-describedby="prefix+'-description'" :aria-busy="busy" tabindex="-1">
      <h2 :id="prefix+'-title'">{{ title }}</h2>
      <p :id="prefix+'-description'">{{ description }}</p>
      <p v-if="note" class="muted">{{ note }}</p>
      <p v-if="error" class="inline-warning" role="alert">{{ error }}</p>
      <div class="confirm-actions">
        <button type="button" class="button" :disabled="busy" @click="emit('acknowledge',true)">{{ actionText }}</button>
        <button ref="acknowledge" type="button" class="button primary" :disabled="busy" @click="emit('acknowledge',false)">{{ dismissText }}</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.modal-backdrop{z-index:16}.modal{max-width:460px}.modal p{line-height:1.65}.modal .confirm-actions{flex-wrap:wrap}
</style>
