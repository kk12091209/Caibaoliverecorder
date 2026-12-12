<script setup>
import { computed, onMounted, ref } from 'vue';
import { HardDrive, Settings, Settings2, SlidersHorizontal, SwatchBook, CircleArrowDown } from 'lucide-vue-next';
import { ui } from '../../shared/ui-copy.js';

const props = defineProps({ hasGeneral: Boolean, hasUpdate: Boolean });
const selected = defineModel({ type: String, required: true });
const tabs = ref(null);
const sections = [
  { id: 'general', title: ui.workbench.设置常规, icon: SlidersHorizontal },
  { id: 'styles', title: ui.workbench.设置弹幕与录制样式, icon: SwatchBook },
  { id: 'storage', title: ui.workbench.设置导出与存储, icon: HardDrive },
  { id: 'advanced', title: ui.workbench.设置高级, icon: Settings2 },
  { id: 'version', title: ui.workbench.更新与关于, icon: CircleArrowDown }
];
const available = computed(() => sections.filter(section => section.id !== 'general' || props.hasGeneral));
const current = computed(() => available.value.find(section => section.id === selected.value) ?? available.value[0]);

function moveTab(event) {
  const list = available.value;
  const index = list.indexOf(current.value);
  const next = {
    ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: list.length - 1
  }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  const target = (next + list.length) % list.length;
  selected.value = list[target].id;
  tabs.value.children[target].focus();
}
onMounted(() => tabs.value.querySelector('[aria-selected="true"]')?.focus({ preventScroll: true }));
</script>

<template>
  <aside class="settings-sidebar">
    <h2><Settings :size="19" aria-hidden="true"/>{{ ui.workbench.设置 }}</h2>
    <div ref="tabs" role="tablist" aria-orientation="vertical" :aria-label="ui.workbench.设置" @keydown="moveTab">
      <button v-for="item in available" :id="'settings-'+item.id+'-tab'" :key="item.id" type="button" role="tab" :title="item.title"
        :aria-selected="current.id===item.id" :aria-controls="'settings-'+item.id+'-body'"
        :tabindex="current.id===item.id?0:-1" @click="selected=item.id">
        <component :is="item.icon" :size="17" aria-hidden="true"/>
        <span>{{ item.title }}</span>
        <i v-if="item.id==='version'&&hasUpdate" :aria-label="ui.updates.发现可用更新"/>
      </button>
    </div>
  </aside>
  <div class="settings-content">
    <h3 class="settings-title">{{ current.title }}</h3>
    <!-- Keep dialogs and in-flight work alive when switching sections. -->
    <section v-for="item in available" v-show="current.id===item.id" :id="'settings-'+item.id+'-body'"
      :key="item.id" class="settings-group" role="tabpanel" :aria-labelledby="'settings-'+item.id+'-tab'">
      <slot :name="item.id"/>
    </section>
  </div>
</template>
