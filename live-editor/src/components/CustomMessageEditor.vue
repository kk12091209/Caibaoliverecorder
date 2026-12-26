<script setup>
import { ref, computed, onMounted } from 'vue';
import { Minus, Plus, Send, LocateFixed, Check } from 'lucide-vue-next';
import { MAX_EDITED_NICKNAME } from '../../shared/message-edits.js';
import { validateCustomMessages, MAX_CUSTOM_TEXT as MAX_EDITED_TEXT } from '../../shared/custom-messages.js';
import { formatVideoTime } from '../video-time.js';

const props=defineProps({target:{type:Object,required:true},duration:Number,busy:Boolean});
const emit=defineEmits(['save','close']);
const target=props.target;
const user=ref(target.message?.user||target.nickname||''),text=ref(target.message?.text||'');
const time=ref(formatVideoTime(target.message?.time??target.at));
const highlight=ref(target.highlighted),error=ref(''),nicknameInput=ref(null),bodyInput=ref(null);
const latest=computed(()=>Math.max(0,Math.ceil(props.duration)-1));
const seconds=computed(()=>{
  const parts=/^(\d+):([0-5]\d):([0-5]\d)$/.exec(time.value.trim());
  return parts?Number(parts[1])*3600+Number(parts[2])*60+Number(parts[3]):NaN;
});
function step(delta){
  const at=Number.isFinite(seconds.value)?seconds.value:target.at;
  time.value=formatVideoTime(Math.max(0,Math.min(latest.value,at+delta)));
}
function onEnter(event){
  if(event.isComposing||event.keyCode===229)return;
  event.preventDefault();
  submit();
}
function submit(){
  if(props.busy)return;
  try{
    const [message]=validateCustomMessages([{id:target.id,time:seconds.value,user:user.value,text:text.value}],props.duration);
    emit('save',message,highlight.value);
  }catch(e){error.value=e.message;}
}
onMounted(()=>{(user.value?bodyInput:nicknameInput).value?.focus();});
</script>

<template>
  <form class="custom-editor" @submit.prevent="submit" @input="error=''">
    <div class="custom-time">
      <label for="custom-time">出现时间</label>
      <div>
        <button type="button" class="icon-button" :disabled="busy||seconds<=0" aria-label="提前一秒" title="提前一秒" @click="step(-1)"><Minus :size="15"/></button>
        <input id="custom-time" v-model="time" required placeholder="00:00:00" maxlength="12" :disabled="busy" @keydown.up.prevent="step(1)" @keydown.down.prevent="step(-1)"/>
        <button type="button" class="icon-button" :disabled="busy||seconds>=latest" aria-label="推后一秒" title="推后一秒" @click="step(1)"><Plus :size="15"/></button>
        <button type="button" class="button small" :disabled="busy" :title="'回到 '+formatVideoTime(target.at)" @click="time=formatVideoTime(target.at);error=''"><LocateFixed :size="14"/>当前时间</button>
      </div>
    </div>
    <label>发送昵称<input ref="nicknameInput" v-model="user" required autocomplete="off" placeholder="填写昵称" :disabled="busy" :maxlength="MAX_EDITED_NICKNAME"/></label>
    <label>弹幕内容<textarea ref="bodyInput" v-model="text" rows="3" required placeholder="写一句弹幕…" :disabled="busy" :maxlength="MAX_EDITED_TEXT" @keydown.enter.exact="onEnter"/></label>
    <div class="custom-extras">
      <label class="checkbox"><input type="checkbox" v-model="highlight" :disabled="busy"/>突出显示</label>
      <span>{{ text.length }} / {{ MAX_EDITED_TEXT }}</span>
    </div>
    <p v-if="error" class="inline-warning" role="alert">{{ error }}</p>
    <p class="custom-hint">仅用于这份录像的预览和带弹幕导出，不会发送到直播间。</p>
    <div class="custom-actions">
      <button type="button" class="button" :disabled="busy" @click="emit('close')">取消</button>
      <button type="submit" class="button primary" :disabled="busy||!user.trim()||!text.trim()"><Check v-if="target.message" :size="16"/><Send v-else :size="16"/>{{ target.message?'保存修改':'添加弹幕' }}</button>
    </div>
  </form>
</template>
