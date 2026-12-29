<script setup>
import {computed,onBeforeUnmount,onMounted,provide,ref,watch} from 'vue';
import {ExternalLink,Gift,ImagePlus,Play,Pause,RotateCcw} from 'lucide-vue-next';
import {api} from '../api.js';
import {openIconGenerator} from '../desktop.js';
import {DEFAULT_GIFT_STYLE} from '../../shared/gifts.js';
import {superChatTiers} from '../../shared/gift-layout.js';
import {previewChats} from '../gift-preview.js';
import {backgroundNames,centeredFrame,chatChoice,chatColorNames,configuredGifts,emptyAppearance,giftKey,imageUrl,maxImageBytes,selectedArt} from '../../shared/gift-appearance.js';
import GiftIcon from './GiftIcon.vue';
import GiftOverlay from './GiftOverlay.vue';

const props=defineProps({appearance:Object,giftStyle:Object});
const emit=defineEmits(['changed','busy','close']);
const draft=ref(JSON.parse(JSON.stringify(props.appearance??emptyAppearance())));
provide('giftAppearance',draft);
const sc=ref(false),platform=ref(''),search=ref(''),onlyCustom=ref(false),selected=ref('');
const file=ref(),confirm=ref(),busy=ref(false),error=ref(''),notice=ref(''),catalog=ref([]);
const labels={bilibili:'B站',douyin:'抖音'},page=ref(0),pageSize=12,loading=ref(true);
onMounted(async()=>{
  try{catalog.value=await api('gift-appearance');}
  catch(e){error.value=e.message;}
  finally{loading.value=false;}
  const fresh=await api('gift-appearance?refresh=1').catch(()=>null);
  if(fresh)catalog.value=fresh;
});
const gifts=computed(()=>{
  const rows=new Map(catalog.value.map(g=>[giftKey(g),g]));
  // Keep custom entries manageable even after the last recording was removed.
  for(const g of configuredGifts(draft.value))if(!rows.has(giftKey(g)))rows.set(giftKey(g),g);
  const query=search.value.trim().toLowerCase();
  return [...rows.values()].filter(g=>(!platform.value||g.platform===platform.value)&&
    (!onlyCustom.value||selectedArt(draft.value,g))&&(g.name.toLowerCase().includes(query)||g.giftId?.includes(query)));
});
const pages=computed(()=>Math.max(1,Math.ceil(gifts.value.length/pageSize)));
const visible=computed(()=>gifts.value.slice(page.value*pageSize,(page.value+1)*pageSize));
const active=computed(()=>visible.value.find(g=>giftKey(g)===selected.value)??visible.value[0]);
watch(pages,n=>{if(page.value>=n)page.value=n-1;});
watch([platform,search,onlyCustom],()=>{page.value=0;});
const tier=ref(30);
const current=computed(()=>chatChoice(draft.value,tier.value));
const customColors=computed(()=>Object.keys(chatColorNames).some(k=>current.value[k]));
const chosen=computed(()=>sc.value?current.value.background:active.value&&selectedArt(draft.value,active.value));
const colorValue=field=>current.value[field]??(chosen.value||field==='body'?'#ffffff':'#141015');
function updateTier(setting){
  const value=draft.value;
  // Expand a previously global image only when a user first edits one tier.
  if(value.background){
    value.tiers=Object.fromEntries(superChatTiers.map(({minimum})=>[minimum,chatChoice(value,minimum)]));
    value.background='';delete value.frame;
  }
  value.tiers??={};
  if(setting)value.tiers[tier.value]=setting;
  else delete value.tiers[tier.value];
  error.value='';notice.value='';
}
const editing=ref('');
const editingIcon=computed(()=>!!active.value&&editing.value===giftKey(active.value));
watch([platform,search,onlyCustom,sc,page],()=>{editing.value='';});
function editIcon(g){
  selected.value=giftKey(g);
  editing.value=editing.value===selected.value?'':selected.value;
}
function reframe(frame){
  updateTier({...current.value,frame});
}
const zoom=computed({
  get:()=>current.value.frame?.zoom??100,
  set:zoom=>reframe({...current.value.frame??centeredFrame,zoom}),
});
function choose(art){
  notice.value='';error.value='';
  if(sc.value){
    if(art!==chosen.value)updateTier({...current.value,background:art,frame:undefined});
  }
  else if(active.value){
    const gift=active.value,key=giftKey(gift);
    if(art)draft.value.icons[key]={art,name:gift.name,...(!gift.giftId?{preset:true}:{})};
    else delete draft.value.icons[key];
  }
}
async function action(fn){
  if(busy.value)return;
  busy.value=true;emit('busy',true);error.value='';notice.value='';
  try{await fn();return true;}
  catch(e){error.value=e.message;return false;}
  finally{busy.value=false;emit('busy',false);}
}
function upload(){
  const image=file.value.files[0];file.value.value='';
  if(!image)return;
  void action(async()=>{
    if(image.size>maxImageBytes)throw new Error('请选择 2 MB 以内的文件。');
    if(!sc.value&&!/\.ico$/i.test(image.name))throw new Error('礼物图标仅支持 .ico 文件。');
    const data=await new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result.split(',')[1]);
      reader.onerror=()=>reject(new Error('无法打开图片。'));
      reader.readAsDataURL(image);
    });
    const {key}=await api('gift-images',{kind:sc.value?'background':'icon',data});
    choose(key);
  });
}
async function save(reset=false){
  if(reset)confirm.value.close();
  const saved=await action(async()=>{
    const value=await api('gift-appearance',reset?emptyAppearance():draft.value);
    emit('changed',value);
    if(reset){draft.value=emptyAppearance();onlyCustom.value=false;editing.value='';notice.value='已恢复全部礼物样式并保存。';}
  });
  if(saved&&!reset)emit('close');
}

// Magnify the actual overlay's bottom-right column without changing saved regions.
const previewStyle=computed(()=>({...DEFAULT_GIFT_STYLE,textScale:props.giftStyle?.textScale??100,giftHeight:100}));
const events=computed(()=>{
  if(sc.value)return [{...previewChats[tier.value>=100?1:0],platform:'bilibili',type:'sc',id:`preview-${tier.value}`,time:.1,totalPrice:tier.value||10}];
  const gift=active.value;
  if(!gift)return [];
  const guard=gift.type==='guard';
  const items=[{...gift,id:'current',time:.1,user:previewChats[0].user,count:guard?1:10}];
  if(gift.platform==='bilibili'){
    const second=catalog.value.find(g=>g.platform===gift.platform&&(guard?g.type==='gift'&&g.name==='小花花':g.type==='guard'&&g.name==='舰长'));
    if(second)items.push({...second,id:'second',time:.35,user:previewChats[1].user,count:1});
  }
  return items;
});
const time=ref(1),playing=ref(false);
watch([sc,tier,selected],()=>{playing.value=false;error.value='';notice.value='';});
let frame;
watch(playing,on=>{
  cancelAnimationFrame(frame);
  if(!on){time.value=1;return;}
  const start=performance.now();
  const period=sc.value?superChatTiers.find(t=>t.minimum===tier.value).short+.5:5.8;
  function step(now){time.value=(now-start)/1000%period;frame=requestAnimationFrame(step);}
  frame=requestAnimationFrame(step);
});
onBeforeUnmount(()=>cancelAnimationFrame(frame));
</script>

<template>
  <fieldset class="appearance" :disabled="busy">
    <header><h2><Gift :size="22"/>礼物样式</h2>
      <button class="button small" @click="confirm.showModal()"><RotateCcw :size="14"/>全部恢复默认</button>
    </header>
    <nav>
      <button :aria-pressed="!sc" @click="sc=false">礼物图标</button>
      <button :aria-pressed="sc" @click="sc=true">醒目留言背景</button>
    </nav>
    <div class="columns">
      <div class="choices">
        <template v-if="!sc">
          <div class="tools">
            <select v-model="platform" aria-label="平台"><option value="">全部平台</option><option v-for="(name,id) in labels" :key="id" :value="id">{{name}}</option></select>
            <input v-model="search" type="search" placeholder="搜索礼物名称或 ID" aria-label="搜索礼物名称或 ID"/>
            <label class="checkbox"><input v-model="onlyCustom" type="checkbox"/>仅自定义</label>
          </div>
          <div :key="page" class="rows" :class="{editing:editingIcon}">
            <button v-for="g in visible" :key="giftKey(g)" :aria-expanded="editing===giftKey(g)"
                    :title="[labels[g.platform],g.name,g.giftId].filter(Boolean).join(' · ')" @click="editIcon(g)">
              <GiftIcon :gift="g"/>
              <span class="item-name">{{g.name}}<small>{{labels[g.platform]}} · {{selectedArt(draft,g)?'自定义':g.iconUrl?'官方':'暂无图标'}} {{g.giftId}}</small></span>
              <span class="edit-label">{{editing===giftKey(g)?'收起':'编辑'}}</span>
            </button>
            <p v-if="!gifts.length">{{loading?'正在加载礼物…':platform==='douyin'&&!onlyCustom&&!search?'录制抖音直播收到礼物后，会在这里显示。':'没有符合条件的礼物'}}</p>
          </div>
          <div v-if="pages>1" class="pager">
            <small>共 {{gifts.length}} 项</small>
            <button class="text-button" :disabled="!page" @click="page--">上一页</button>
            <span>{{page+1}} / {{pages}}</span>
            <button class="text-button" :disabled="page+1>=pages" @click="page++">下一页</button>
          </div>
          <template v-if="editingIcon">
            <div class="icon-heading">
              <strong>{{active.name}} · {{labels[active.platform]}}</strong>
              <button class="text-button" title="打开 favicon.io，下载并解压后选择 favicon.ico" @click="openIconGenerator">在线生成图标 <ExternalLink :size="13"/></button>
            </div>
          </template>
        </template>
        <template v-else>
          <div class="icon-heading">
            <strong>金额分档</strong>
            <button class="text-button" :disabled="!chosen&&!customColors" @click="updateTier(null)">恢复本档默认</button>
          </div>
          <div class="tiers" role="group" aria-label="金额分档">
            <button v-for="t in superChatTiers" :key="t.minimum" class="tier" :aria-pressed="tier===t.minimum"
              :style="{borderColor:t.header,background:t.background,color:t.ink}" @click="tier=t.minimum"
              :title="!t.minimum?`低于 ${t.maximum} 元或金额未知`:t.maximum===Infinity?`${t.minimum} 元及以上`:`${t.minimum} 元至不足 ${t.maximum} 元`">
              {{t.minimum?`¥${t.minimum}+`:`<¥${t.maximum}`}}
            </button>
          </div>
          <div class="icon-heading">
            <strong>内置背景</strong>
            <button class="text-button" :disabled="!chosen" @click="choose('')">使用默认背景</button>
          </div>
          <div class="backgrounds">
            <button v-for="(name,id) in backgroundNames" :key="id" :aria-pressed="chosen===id" @click="choose(id)">
              <img :src="imageUrl(id)" alt=""/>{{name}}
            </button>
          </div>
          <div class="actions upload">
            <button class="button small" @click="file.click()"><ImagePlus :size="15"/>{{chosen?.length===64?'更换背景':'上传背景'}}</button>
            <small>PNG、JPG、WebP · 最大 2 MB</small>
          </div>
          <div class="icon-heading">
            <strong>文字颜色</strong>
            <button class="text-button" :disabled="!customColors"
              @click="updateTier({background:chosen,frame:current.frame})">恢复原色</button>
          </div>
          <div class="colors">
            <label v-for="(label,field) in chatColorNames" :key="field">{{label}}
              <input type="color" :aria-label="`${label}颜色`" :value="colorValue(field)" @input="updateTier({...current,[field]:$event.target.value})"/>
            </label>
          </div>
        </template>
        <input ref="file" hidden data-gift-image type="file" :accept="sc?'.png,.jpg,.jpeg,.webp':'.ico'" @change="upload"/>
        <template v-if="!sc&&editingIcon">
          <div class="actions">
            <button class="button" @click="file.click()"><ImagePlus :size="16"/>{{chosen?.length===64?'更换图标':'上传图标'}}</button>
            <button class="button" :disabled="!chosen" @click="choose('')">{{active.iconUrl?'恢复官方图标':'恢复默认'}}</button>
          </div>
          <small>仅支持 .ico 图标 · 最大 2 MB</small>
        </template>
      </div>
      <div class="preview">
        <div class="actions"><strong>实际效果预览</strong><button class="button small" @click="playing=!playing"><component :is="playing?Pause:Play" :size="14"/>{{playing?'暂停演示':'播放效果预览'}}</button></div>
        <div class="screen" :class="{chat:sc}">
          <div class="zoom"><GiftOverlay center-preview :style="previewStyle" :events="events" :time="time"
            :editable-background="sc&&!!chosen&&!playing&&!busy" @reframe="reframe"/></div>
        </div>
        <template v-if="sc&&chosen">
          <div class="actions">
            <label for="gift-zoom">缩放</label>
            <input id="gift-zoom" v-model.number="zoom" type="range" min="50" max="300"/>
            <output>{{zoom}}%</output>
            <button class="text-button" @click="reframe({...centeredFrame})">重置位置和大小</button>
          </div>
          <small>{{playing?'暂停演示后可拖动背景。':'在留言卡片上拖动背景，只调整当前档位。'}}</small>
        </template>
      </div>
    </div>
    <footer>
      <span role="status" :class="{'inline-warning':error}">{{busy?'处理中…':error||notice}}</span>
      <button class="button" @click="emit('close')">取消</button>
      <button class="button primary" @click="save()">保存样式</button>
    </footer>
  </fieldset>
  <dialog ref="confirm" aria-labelledby="reset-gift-title" @keydown.esc.stop>
    <h2 id="reset-gift-title">确定恢复全部礼物样式吗？</h2>
    <p>将恢复所有礼物图标和醒目留言背景。</p>
    <p>已设置的礼物展示区域、金额门槛、文字大小、显示开关及其他录制设置将保持不变。</p>
    <div class="confirm-actions"><button class="button" autofocus @click="confirm.close()">取消</button><button class="button primary" @click="save(true)">确认恢复</button></div>
  </dialog>
</template>

<style scoped>
.appearance{margin:0;padding:0;border:0;min-width:0;font-size:14px}
header,nav,.tools,.actions,footer,.rows button{display:flex;align-items:center;gap:10px}
header,.preview .actions{justify-content:space-between}
header{padding-right:36px}
.appearance h2,.appearance input,.appearance select,.appearance p{margin:0}
nav{border-bottom:1px solid var(--line);margin:14px 0 18px;gap:20px}
nav button{padding:10px 2px;background:none;border:0;border-bottom:2px solid transparent;color:var(--muted)}
nav button[aria-pressed=true],nav button:hover{border-color:var(--accent);color:var(--accent-dark)}
.columns{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px}
.choices,.preview{display:flex;flex-direction:column;gap:12px;min-width:0}
.tools select{width:auto;height:36px;font:inherit;background:var(--card);color:var(--text);border:1px solid var(--control-edge);padding:0 8px;border-radius:var(--radius-control)}
.tools input[type=search]{flex:1;min-width:0}
.rows{height:332px;overflow:auto;display:grid;align-content:start;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px}
.rows.editing{height:218px}
.pager{display:flex;align-items:center;gap:12px;font-size:13px;color:var(--muted);font-variant-numeric:tabular-nums}
.pager small{margin-right:auto}
.rows button{gap:8px;min-width:0;border-color:var(--line)}
.rows button[aria-expanded=true]{background:var(--control-tint);border-color:var(--accent)}
.rows button:hover{background:var(--hover)}
.rows .gift-icon{width:23px;height:23px}
.edit-label,.icon-heading .text-button{font-size:12px;color:var(--accent-dark);flex:none}
.icon-heading,.icon-heading button{display:flex;align-items:center;gap:5px;justify-content:space-between}
.icon-heading strong,.item-name,.item-name small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.item-name{flex:1;text-align:left}
.item-name small{display:block;max-width:none;margin-top:2px}
.actions input[type=range]{width:0;min-width:40px;flex:1;accent-color:var(--accent)}
.actions output{width:4ch;font-variant-numeric:tabular-nums}
.actions .text-button{white-space:nowrap;font-size:12px}
.rows button,.backgrounds button{background:none;padding:5px 8px;border:1px solid transparent;border-radius:var(--radius-control);color:var(--text)}
.rows button{width:100%;text-align:left}
.rows p{padding:24px;text-align:center;grid-column:1/-1}
small{color:var(--muted);font-size:12px;max-width:35%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.choices>small{max-width:100%;white-space:normal}
.choices button[aria-pressed]:hover{background:var(--hover)}
.choices button[aria-pressed=true]{background:var(--control-tint);border-color:var(--accent);color:var(--accent-dark)}
.backgrounds{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
.backgrounds button{display:flex;align-items:center;gap:8px;font-size:13px;padding:4px;border-color:var(--line)}
.backgrounds img{width:51%;aspect-ratio:1.85;object-fit:cover;border-radius:5px}
.tiers{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:7px;padding:3px}
.tier{padding:0;border:0;border-top:11px solid;border-radius:5px;text-align:center;font-size:12px;line-height:26px;font-weight:600}
.tier:hover,.tier[aria-pressed=true]{outline:2px solid var(--accent);outline-offset:2px}
.tier:hover:not([aria-pressed=true]){outline-color:var(--control-edge)}
.upload small,.preview small{max-width:100%;white-space:normal}
.colors{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.colors label{display:flex;align-items:center;justify-content:space-between;gap:4px;font-size:13px;padding:6px 10px;border:1px solid var(--line);border-radius:var(--radius-control);cursor:pointer}
.appearance .colors input[type=color]{width:42px;max-width:56%;height:26px;padding:0;border:1px solid color-mix(in srgb,var(--text) 35%,transparent);border-radius:6px;background:none;cursor:pointer}
.colors input::-webkit-color-swatch-wrapper{padding:0}
.colors input::-webkit-color-swatch{border:0;border-radius:5px}
@media(max-width:920px){.tiers{grid-template-columns:repeat(auto-fit,minmax(52px,1fr))}}
.screen{overflow:hidden;position:relative;aspect-ratio:516/438;border-radius:var(--radius-card);background:linear-gradient(145deg,#44576c,#182838 65%,#263d42)}
.screen.chat{aspect-ratio:516/318}
.zoom{position:absolute;bottom:50%;right:0;width:calc(100% * 1920 / 516);aspect-ratio:16/9}
.zoom :deep(.gift-surface){overflow:visible}
footer{margin-top:18px;border-top:1px solid var(--line);padding-top:16px}
footer span{margin-right:auto;color:var(--muted);font-size:13px}
dialog{margin:auto;padding:24px;border:1px solid var(--line);border-radius:var(--radius-card);background:var(--card);color:var(--text);width:min(440px,90vw)}
dialog::backdrop{background:#10132280}
@media(max-width:820px){.columns{grid-template-columns:1fr}.screen{max-width:420px;width:100%;align-self:center}.tools{flex-wrap:wrap}.tools input[type=search]{min-width:110px}}
@media(max-width:460px){.rows{grid-template-columns:1fr}.actions{flex-wrap:wrap}.colors label{padding:5px}.colors input{width:28px}.backgrounds button{flex-direction:column;gap:3px}.backgrounds img{width:100%}}
</style>
