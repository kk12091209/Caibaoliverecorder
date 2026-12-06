import { ui } from '../shared/ui-copy.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import {computed, effectScope, nextTick, reactive, ref, watch} from 'vue';

async function fixture(mac=true){
  const sent=[],listeners=new Map(),timers=new Map();let count=0;
  const window={
    addEventListener:(event,fn)=>listeners.set(event,fn),
    removeEventListener:event=>listeners.delete(event),
  };
  if(mac)window.webkit={messageHandlers:{caibo:{postMessage:message=>sent.push(message)}}};
  const context=vm.createContext({ui,window,Map,Error,Promise,setTimeout:fn=>{timers.set(++count,fn);return count;},clearTimeout:id=>timers.delete(id)});
  const source=await fs.readFile(new URL('../src/desktop.js',import.meta.url),'utf8');
  vm.runInContext(source.replace("import { ui } from '../shared/ui-copy.js';", '').replaceAll('export ','')+'\nthis.power={getPowerStatus,openPowerSettings,isMacDesktop,watchPowerStrategy};',context);
  return {api:context.power,sent,timers,reply:data=>listeners.get('caibo-native')({detail:data}),
    setStrategy(enabled, needsActivation = false, hasTargets) {
      window.caiboPowerStrategy={enabled, needsActivation, hasTargets};
      listeners.get('caibo-power-strategy-change')?.();
    }};
}
test('休眠桥接只发送固定动作，用对应回复更新状态，打开设置不伪造开启结果',async()=>{
  const f=await fixture(),pending=f.api.getPowerStatus();
  assert.equal(f.sent[0].action,'powerStatus');assert.deepEqual(Object.keys(f.sent[0]).sort(),['action','id']);
  f.reply({id:'other',value:{lid:'enabled'}});assert.equal(f.timers.size,1);
  f.reply({id:f.sent[0].id,value:{version:2,systemSleepAC:'disabled',lid:'disabled',protection:'active'}});
  assert.equal((await pending).lid,'disabled');assert.equal(f.timers.size,0);
  const open=f.api.openPowerSettings();assert.equal(f.sent[1].action,'openPowerSettings');
  f.reply({id:f.sent[1].id,value:true});assert.equal(await open,true);
});
test('旧版组件超时可重试，迟到回复不污染新检测，错误原样反馈',async()=>{
  const f=await fixture(),pending=f.api.getPowerStatus();
  [...f.timers.values()][0]();await assert.rejects(pending,/旧版桌面组件/);
  const retry=f.api.getPowerStatus();f.reply({id:f.sent[0].id,value:{lid:'enabled'}});
  f.reply({id:f.sent[1].id,error:'系统拒绝读取'});await assert.rejects(retry,/系统拒绝读取/);
});
test('网页和 Windows 不调用 Mac 休眠接口',async()=>{
  const f=await fixture(false);assert.equal(f.api.isMacDesktop,false);
  await assert.rejects(f.api.getPowerStatus(),/Mac 桌面应用/);assert.equal(f.sent.length,0);
  f.api.watchPowerStrategy(()=>assert.fail('非 Mac 界面收到了防休眠状态'));
  f.setStrategy(true);
});

test('防休眠开关和保护提醒独立更新，不发起电源查询',async()=>{
  const f=await fixture(), states=[];
  f.setStrategy(true);
  const stop=f.api.watchPowerStrategy(state=>states.push([state.enabled,state.needsActivation,state.hasTargets]));
  f.setStrategy(true,true,true);
  f.setStrategy(true,false,true);
  f.setStrategy(true,false,false);
  f.setStrategy(false,false,'unknown');
  f.setStrategy('unknown');
  stop();
  f.setStrategy(true);
  assert.deepEqual(states,[[true,false,undefined],[true,true,true],[true,false,true],[true,false,false],[false,false,undefined]]);
  assert.deepEqual(f.sent,[]);
});

test('常规折叠或页面隐藏时暂停检测，展开立即刷新，旧回复不能覆盖开关操作',async t=>{
  const source=await fs.readFile(new URL('../src/components/PowerSettings.vue',import.meta.url),'utf8');
  const script=source.split('<script setup>')[1].split('</script>')[0].replace(/^import .*$/gm,'');
  const props=reactive({active:false}),scope=effectScope(),window=new EventTarget(),document=new EventTarget();
  const intervals=new Set(),checks=[],command=Promise.withResolvers();
  let unmount;
  const context=vm.createContext({
    ui,window,document,ref,watch,computed,defineProps:()=>props,
    onMounted:fn=>fn(),onBeforeUnmount:fn=>{unmount=fn;},
    setInterval:fn=>{intervals.add(fn);return fn;},clearInterval:fn=>intervals.delete(fn),
    getPowerStatus:()=>{const check=Promise.withResolvers();checks.push(check);return check.promise;},
    changeClosedLidGuard:()=>command.promise,
  });
  const component=scope.run(()=>vm.runInContext(script+'\n({guardAvailable,guardEnabled,commandGuard})',context));
  t.after(()=>{unmount();scope.stop();});
  const reply=(enabled,available=true)=>({version:2,lid:'disabled',protection:'standby',systemSleepAC:'enabled',closedLid:{enabled,available}});
  window.dispatchEvent(new Event('focus'));
  assert.equal(checks.length,0);assert.equal(intervals.size,0);
  props.active=true;await nextTick();
  assert.equal(checks.length,1);assert.equal(intervals.size,1);
  document.hidden=true;document.dispatchEvent(new Event('visibilitychange'));await nextTick();
  window.dispatchEvent(new Event('focus'));
  assert.equal(checks.length,1);assert.equal(intervals.size,0);
  document.hidden=false;document.dispatchEvent(new Event('visibilitychange'));await nextTick();
  assert.equal(checks.length,2);assert.equal(intervals.size,1);
  checks[1].resolve(reply(true));await new Promise(setImmediate);
  assert.equal(component.guardEnabled.value,true);
  window.dispatchEvent(new Event('focus'));
  const closing=component.commandGuard('stop');
  props.active=false;await nextTick();
  command.resolve({enabled:false,available:true});await closing;
  checks[0].resolve(reply(true));checks[2].resolve(reply(true));await new Promise(setImmediate);
  assert.equal(component.guardEnabled.value,false);
  assert.equal(checks.length,3);assert.equal(intervals.size,0);
  props.active=true;await nextTick();
  checks[3].resolve(reply(true,false));await new Promise(setImmediate);
  assert.equal(component.guardAvailable.value,false);
});
