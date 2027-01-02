<script setup>
import {computed} from 'vue';
import {ChevronDown,ChevronUp,Layers,Scissors,AlertCircle} from 'lucide-vue-next';
import {ui} from '../../shared/ui-copy.js';
import {foregroundTask,shortClock} from '../studio-state.js';
const props=defineProps({summary:Object,expanded:Boolean,clips:Number,jobs:Array,postings:Array,jobStatus:Function,postingStatus:Function});
defineEmits(['toggle','clips']);
const task=computed(()=>foregroundTask(props.jobs,props.postings));
const current=computed(()=>task.value?.job);
const posting=computed(()=>task.value?.posting);
</script>
<template>
  <div class="studio-taskbar" @keydown.space.stop>
    <button type="button" class="task-toggle" :aria-expanded="expanded" aria-controls="recording-tasks"
      :title="(!task&&summary?.note)||(expanded?ui.studio.收起任务:ui.studio.查看任务)" @click="$emit('toggle')">
      <span class="task-heading"><Layers :size="19"/>{{ ui.studio.后台任务 }}</span>
      <template v-if="task">
        <AlertCircle v-if="task.alert" class="task-alert" :size="16"/>
        <span>{{ current?ui.workbench.导出任务:ui.autoPost.自动投稿 }}</span>
        <progress v-if="current?.status==='running'" max="1" :value="current.progress" :aria-label="ui.workbench.处理进度"/>
        <progress v-else-if="posting?.status==='uploading'&&!posting.retry&&Number.isFinite(posting.progress)"
          :value="posting.progress" max="1" :aria-label="ui.autoPost.上传中"/>
        <span class="task-state" :class="{'task-alert':task.alert}">{{ current?jobStatus(current):postingStatus(posting.retry?'waiting-retry':posting.stage||posting.status) }}</span>
      </template>
      <template v-else-if="summary">
        <span v-if="summary.recording" class="task-kind">{{ summary.scope==='full'?ui.studio.弹幕预处理:ui.preparation.仅预处理已选片段 }}</span>
        <span v-if="summary.total" class="task-numbers">{{ shortClock(summary.prepared) }} / {{ shortClock(summary.total) }}
          <span>({{ summary.percent }}%)</span></span>
        <progress v-if="summary.total" max="1" :value="summary.ratio" :aria-label="ui.workbench.后台预处理进度"/>
        <span class="task-state">{{ summary.label }}</span>
        <span v-if="summary.pending>0" class="task-pending">{{ ui.studio.待处理 }} {{ shortClock(summary.pending) }}</span>
      </template>
      <span v-else-if="jobs[0]?.status==='done'" class="task-state">{{ ui.workbench.导出完成 }}</span>
      <span v-else class="task-quiet">{{ ui.studio.任务空闲 }}</span>
      <component :is="expanded?ChevronDown:ChevronUp" :size="17" class="task-chevron"/>
    </button>
    <button v-if="clips" type="button" class="bar-clips" :title="ui.studio.查看选段" @click="$emit('clips')">
      <Scissors :size="16"/>{{ ui.studio.选段 }} {{ clips }}
    </button>
  </div>
</template>
