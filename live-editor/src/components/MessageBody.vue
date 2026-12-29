<script setup>
import { Trophy } from 'lucide-vue-next';
import { ui } from '../../shared/ui-copy.js';
import { giftPrice } from '../../shared/gifts.js';
import { formatVideoTime as format } from '../video-time.js';
import MessageMatch from './MessageMatch.vue';
import GiftIcon from './GiftIcon.vue';

defineProps({message: {type: Object, required: true}, pattern: RegExp, highlighted: Boolean});
</script>

<template>
  <span class="message-meta">
    <time>{{ format(message.time) }}</time>
    <small v-if="message.custom" class="custom-badge">自定义</small>
    <span :title="message.user"><MessageMatch :text="message.user" :pattern="pattern"/></span>
  </span>
  <span v-if="message.type==='d'" class="message-text">
    <span v-if="highlighted" class="highlight-mark" :title="ui.workbench.已突出显示">✦ </span><MessageMatch :text="message.text" :pattern="pattern"/>
  </span>
  <template v-else-if="message.type==='lottery'">
    <span class="message-event-line">
      <Trophy class="lottery-icon" :size="17" aria-hidden="true"/>
      <span class="message-event-name"><MessageMatch :text="message.text" :pattern="pattern"/></span>
    </span>
  </template>
  <template v-else-if="message.type==='sc'">
    <span class="message-event-line">
      <span class="message-type-badge"><MessageMatch :text="message.name" :pattern="pattern"/></span>
      <span class="message-event-price">{{ giftPrice(message) }}</span>
    </span>
    <span class="message-text super-chat-body"><MessageMatch :text="message.text" :pattern="pattern"/></span>
  </template>
  <span v-else class="message-event-line">
    <GiftIcon :gift="message"/>
    <span class="message-event-name">{{ ui.workbench.送出 }} <MessageMatch :text="message.name" :pattern="pattern"/> × {{ message.count }}</span>
    <span class="message-event-price">{{ giftPrice(message) }}</span>
  </span>
</template>
