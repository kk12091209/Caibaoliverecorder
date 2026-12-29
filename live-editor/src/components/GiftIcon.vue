<script setup>
import {computed,inject,ref,watch} from 'vue';
import {imageUrl,selectedArt} from '../../shared/gift-appearance.js';
const props=defineProps({gift:Object,video:Boolean});
const appearance=inject('giftAppearance',null);
const attempt=ref(0);
const sources=computed(()=>[imageUrl(selectedArt(appearance?.value,props.gift)),props.gift.iconUrl].filter(Boolean));
watch(()=>sources.value.join('|'),()=>attempt.value=0);
</script>
<template><span v-if="sources[attempt]" class="gift-icon"><img :key="sources[attempt]" :src="sources[attempt]" alt="" referrerpolicy="no-referrer" @error="attempt++"/></span></template>
<style scoped>.gift-icon{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:28px;height:28px;color:#d29f51}.gift-icon img{height:100%;width:100%;object-fit:contain}.gift-icon svg{height:75%;width:75%}</style>
