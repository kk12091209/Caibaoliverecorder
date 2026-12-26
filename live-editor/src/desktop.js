import { ui } from '../shared/ui-copy.js';
const pending = new Map();
let counter = 0;
const bridge=window.chrome?.webview;
const macBridge=window.webkit?.messageHandlers?.caibo;
export const isDesktop = !!(bridge||macBridge);
export const isMacDesktop = !!macBridge;
function receive(event) {
  const message = event.data??event.detail, request = pending.get(message?.id);
  if (!request) return;
  pending.delete(message.id); clearTimeout(request.timer);
  if (message.error) request.reject(new Error(message.error)); else request.resolve(message.value);
}
if(bridge)bridge.addEventListener('message',receive);
if(macBridge)window.addEventListener('caibo-native',receive);
function post(message){if(bridge)bridge.postMessage(message);else macBridge?.postMessage(message);}
export const authorPage = 'https://space.bilibili.com/3546729402076115';
function openPublicPage(url) {
  if (isDesktop) { post({ action: 'openExternal', url }); return; }
  window.open(url, '_blank', 'noopener');
}
export const openAuthorPage = () => openPublicPage(authorPage);
export const openStudioPage = () => openPublicPage('https://www.caibao.media/');
export const openIconGenerator = () => openPublicPage('https://favicon.io/favicon-converter/');
export function pickExportFolder(initial) {
  if (!isDesktop) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const id = String(++counter), timer = setTimeout(() => { pending.delete(id); reject(new Error(ui.desktop.文件夹选择已超时请重试)); }, 300000);
    pending.set(id, { resolve, reject, timer });
    post({ id, action: 'pickExportFolder', initial });
  });
}

export function applyUpdate() {
  if (!isDesktop) return Promise.reject(new Error(ui.desktop.请在桌面应用中更新));
  return new Promise((resolve, reject) => {
    const id=String(++counter),timer=setTimeout(()=>{pending.delete(id);reject(new Error(ui.desktop.更新准备超时请稍后重试));},120000);
    pending.set(id,{resolve,reject,timer});post({id,action:'applyUpdate'});
  });
}

function powerRequest(action,payload={},timeout=5000) {
  if(!isMacDesktop)return Promise.reject(new Error(ui.desktop.请在Mac桌面应用中查看休眠状态));
  return new Promise((resolve,reject)=>{
    const id=String(++counter),timer=setTimeout(()=>{pending.delete(id);reject(new Error(ui.desktop.桌面回复读取失败));},timeout);
    pending.set(id,{resolve,reject,timer});post({id,action,...payload});
  });
}
export const getPowerStatus=()=>powerRequest('powerStatus');
export const openPowerSettings=()=>powerRequest('openPowerSettings');
export const changeClosedLidGuard=command=>powerRequest('closedLidGuard',{command},command==='start'?120000:20000);

export function watchPowerStrategy(onChange) {
  if (!isMacDesktop) return;
  function update() {
    const state = window.caiboPowerStrategy;
    if (typeof state?.enabled === 'boolean') {
      onChange({
        enabled: state.enabled,
        needsActivation: state.needsActivation === true,
        hasTargets: typeof state.hasTargets === 'boolean' ? state.hasTargets : undefined,
      });
    }
  }
  window.addEventListener('caibo-power-strategy-change', update);
  update();
  return () => window.removeEventListener('caibo-power-strategy-change', update);
}
