// Exercise the actual Windows desktop executable and WebView2, not a standalone browser.
import { seedScrubFixture, verifyScrubbing } from './verify-scrubbing.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const root=path.resolve(process.argv[2]),out=path.resolve(process.argv[3]);
assert.equal(process.platform,'win32');
const {chromium}=await import(pathToFileURL(path.resolve(process.env.CAIBO_PLAYWRIGHT_MODULE)));
const app=path.join(root,'程序组件','live-editor'),data=path.join(app,'data'),exe=path.join(root,'录播机.exe');
await fs.mkdir(out,{recursive:true});
const testScrub=process.argv.includes('--scrub');
if(testScrub)await seedScrubFixture({app,data,ffmpeg:path.resolve(app,'../runtime/ffmpeg/ffmpeg.exe'),output:out});
const listener=net.createServer();await new Promise(r=>listener.listen(0,'127.0.0.1',r));const debugPort=listener.address().port;await new Promise(r=>listener.close(r));
const verifyWriter=process.argv.includes('--capture');
let browser,child,endpoint;const events=[],failures=[];
const record=(type,detail={})=>events.push({at:new Date().toISOString(),type,...detail});
const safeUrl=value=>{try{const u=new URL(value);return u.protocol==='http:'&&u.hostname==='127.0.0.1'?u.origin+u.pathname:u.protocol;}catch{return 'invalid';}};
const readEndpoint=async()=>{try{return JSON.parse(await fs.readFile(path.join(data,'desktop-service.json'),'utf8'));}catch{return null;}};
const request=async(action)=>{
 endpoint=await readEndpoint();if(!endpoint)return;
 try{return await fetch(endpoint.origin+'/internal/desktop',{method:'POST',headers:{'X-Caibo-Instance':endpoint.token,'Content-Type':'application/json'},body:JSON.stringify(action),signal:AbortSignal.timeout(3000)});}catch{}
};
async function checkPackagedWriter(){
 const receipt=path.join(data,'bili-capture.json');
 let writer;
 for(let i=0;i<120;i++){
  try{writer=JSON.parse(await fs.readFile(receipt,'utf8'));break;}
  catch(error){if(error.code!=='ENOENT')throw error;await delay(100);}
 }
 assert.equal(writer?.engine,'caibo','No independent recording process for this desktop');
 assert.ok(Number.isInteger(writer.pid)&&writer.pid>0&&writer.pid!==endpoint.pid);
 for(const [actual,expected] of [[writer.entry,path.join(app,'server/bili-capture-worker.js')],
   [writer.node,path.join(root,'程序组件/runtime/node/node.exe')],[writer.root,data]]) {
  assert.equal((await fs.realpath(actual)).toLowerCase(),(await fs.realpath(expected)).toLowerCase());
 }
 const {stdout}=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',
  '(Get-CimInstance Win32_Process -Filter "ProcessId='+writer.pid+'").ParentProcessId'],
  {timeout:15000,windowsHide:true});
 assert.equal(Number(stdout.trim()),endpoint.pid);
 record('packaged-capture',{engine:writer.engine,owned:true});
}
async function showMonitors(page){
 const monitors=page.getByRole('button',{name:'监控主播',exact:true});
 if(await monitors.getAttribute('aria-pressed')!=='true')await monitors.click();
 await page.getByLabel('主播直播间或抖音名片分享内容').waitFor({state:'visible',timeout:5000});
}
async function verifyAutoPostMenu(page){
 const base=await page.evaluate(async()=>await (await fetch('/api/state')).json());
 assert.equal(base.autoPost?.simulation,false,'The packaged backend must use real submission');
 assert.equal(base.autoPost.cookieConfigured,false,'A fresh package must not contain a Bilibili Cookie');
 assert.equal(base.bilibiliPublisher?.configured,false,'A fresh package must not have an authenticated posting account');
 let cookieConfigured=false;
 const account={uid:'1003',name:'投稿测试账号'};
 const anchors=[
  {key:'bilibili:1001',platform:'bilibili',roomId:'1001',name:'投稿测试主播',enabled:true},
  {key:'douyin-user:1002',platform:'douyin',uid:'1002',ownWebRid:'1002',name:'抖音测试主播',enabled:true},
  {key:'xiaohongshu-user:abcdef0123456789abcdef01',platform:'xiaohongshu',uid:'abcdef0123456789abcdef01',name:'小红书测试主播',enabled:true}
 ];
 const snapshot=()=>({...base,anchors,recorder:{...base.recorder,biliOnline:true,douyinOnline:true,xiaohongshuOnline:true},
  autoPost:{...base.autoPost,cookieConfigured},bilibiliPublisher:{...base.bilibiliPublisher,configured:cookieConfigured,cookieConfigured,accountUid:cookieConfigured?account.uid:''}});
 await page.route('**/api/state?view=summary',route=>route.fulfill({json:snapshot()}));
 // Both transports must see the same anchors or the live first snapshot replaces the fixture.
 const origin=new URL(page.url()).origin;
 const summaryStream=url=>url.origin===origin&&url.pathname==='/api/events'&&
  url.searchParams.get('view')==='summary'&&url.searchParams.get('sessions')==='rows';
 await page.route(summaryStream,route=>route.fulfill({contentType:'text/event-stream',body:`data: ${JSON.stringify(snapshot())}\n\n`}));
 await page.route('**/api/bilibili-publication-categories',route=>route.fulfill({json:{categories:[
  {id:'1',name:'动画',children:[{id:'171',name:'综合'}]},
  {id:'4',name:'游戏',children:[{id:'17',name:'单机游戏'}]}
 ]}}));
 await page.route('**/api/anchors/*/auto-post',route=>route.fulfill({json:{
  enabled:false,titleTemplate:'A的直播回放｜{录制日期}',description:'示例简介',
  homepage:'https://space.bilibili.com/123',tags:['直播回放'],categoryId:171,mode:'danmaku',
  account,copyright:2,source:'https://space.bilibili.com/123'
 }}));
 const settings=page.getByRole('menuitem',{name:'自动投稿设置',exact:true});
 const remove=page.getByRole('menuitem',{name:'移除监控',exact:true});
 const openMenu=name=>page.locator('.monitored-anchor').filter({hasText:name}).click({button:'right',timeout:10000});
 const dialog=page.getByRole('dialog',{name:'自动投稿设置',exact:true});
 for(const configured of [false,true]){
  cookieConfigured=configured;
  await Promise.all([page.waitForResponse(r=>summaryStream(new URL(r.url()))&&r.ok(),{timeout:10000}),page.reload()]);
  await showMonitors(page);
  for(const {name} of anchors){
   await openMenu(name);
   await remove.waitFor({state:'visible',timeout:5000});
   assert.equal(await settings.isVisible(),configured,name);
   if(configured){
    await settings.click();
    await dialog.getByText(name,{exact:true}).waitFor({state:'visible',timeout:5000});
    await dialog.getByText(/投稿测试账号.*1003/).waitFor({state:'visible',timeout:5000});
    assert.equal(await dialog.getByText(/录像来源/).count(),0);
    assert.equal(await dialog.getByText('投稿到 B站',{exact:true}).count(),0);
    await dialog.getByRole('button',{name:'关闭窗口',exact:true}).click();
    await dialog.waitFor({state:'hidden',timeout:5000});
   }else{
    await page.keyboard.press('Escape');
    await remove.waitFor({state:'hidden',timeout:5000});
   }
  }
 }
 await openMenu(anchors[0].name);
 await settings.click();
 const form=page.locator('.auto-post-settings');
 await form.getByText(/投稿测试账号.*1003/).waitFor({state:'visible',timeout:5000});
 const toggle=form.getByLabel('为这位主播开启自动投稿');
 await toggle.waitFor({state:'visible',timeout:5000});
 assert.equal(await toggle.isChecked(),false);
 await toggle.check();
 const parent=form.getByRole('combobox',{name:'选择分区',exact:true});
 const category=form.getByRole('combobox',{name:'选择子分区',exact:true});
 const save=form.getByRole('button',{name:'保存',exact:true});
 await category.locator('option:checked', { hasText: '综合' }).waitFor({state:'attached',timeout:5000});
 assert.equal(await parent.inputValue(),'1');
 await parent.selectOption({label:'游戏'});
 assert.equal(await save.isEnabled(),false);
 await category.selectOption({label:'单机游戏'});
 assert.equal(await save.isEnabled(),true);
 const preview=form.locator('#auto-post-preview');
 await preview.waitFor({state:'visible',timeout:5000});
 assert.match(await preview.innerText(),/A的直播回放｜\d{1,2}月\d{1,2}日/);
 await form.locator('[name="auto-post-mode"][value="dual"]').check();
 await form.getByText('P1 弹幕版 · P2 纯净版',{exact:true}).waitFor({state:'visible',timeout:5000});
}
try{
 child=spawn(exe,[],{cwd:root,stdio:'ignore',env:{...process.env,NO_RECORDER:verifyWriter?'0':'1',EDITOR_DESKTOP_MANAGED:'1',RECORDER_PROJECT_ROOT:root,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${debugPort}`}});
 child.on('exit',(code,signal)=>record('desktop-exit',{code,signal}));
 const deadline=Date.now()+45000;
 while(Date.now()<deadline){
  try{await fetch(`http://127.0.0.1:${debugPort}/json/version`,{signal:AbortSignal.timeout(1000)});browser=await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`,{timeout:5000});break;}catch{await delay(250);}
 }
 endpoint=await readEndpoint();record('backend',{available:!!endpoint});
 assert.ok(browser,'Actual desktop WebView2 did not expose a renderer');
 if(verifyWriter)await checkPackagedWriter();
 const context=browser.contexts()[0];let page=context.pages()[0];
 if(!page)page=await context.waitForEvent('page',{timeout:10000});
 page.on('pageerror',e=>failures.push(e.message));
 page.on('console',m=>{if(['error','warning'].includes(m.type()))record('console',{level:m.type(),text:m.text().replace(/https?:\/\/[^\s]+/g,'[URL]')});});
 page.on('response',r=>{if(r.status()>=400)record('http-error',{url:safeUrl(r.url()),status:r.status()});});
 page.on('requestfailed',r=>record('request-failed',{url:safeUrl(r.url()),error:r.failure()?.errorText}));
 page.on('framenavigated',f=>{if(f===page.mainFrame())record('navigation',{url:safeUrl(f.url())});});
 try{
  await page.getByRole('button',{name:'设置',exact:true}).waitFor({state:'visible',timeout:35000});
  await showMonitors(page);
  const materials=page.getByRole('button',{name:'录像素材',exact:true});
  await materials.click();
  assert.equal(await page.locator('#room-panel').isVisible(),false);
  assert.equal(await page.locator('#material-panel').isVisible(),true);
  await materials.click();
  assert.equal(await page.locator('#library-panel').isVisible(),false);
  await page.getByRole('button',{name:'监控主播',exact:true}).click();
  await page.locator('#room-panel').waitFor({state:'visible',timeout:5000});
  const status=await page.evaluate(async()=>({status:(await fetch('/api/state')).status,text:document.body.innerText.slice(0,800)}));
  assert.equal(status.status,200);assert.match(status.text,/监控主播/);assert.deepEqual(failures,[]);
  record('interface-ready',{url:safeUrl(page.url()),title:await page.title(),apiStatus:status.status});
  await page.screenshot({path:path.join(out,'loaded.png')});
  await page.getByRole('button',{name:'设置',exact:true}).click();
  const general=page.getByRole('tab',{name:'常规',exact:true});
  await general.waitFor({state:'visible',timeout:5000});
  assert.equal(await general.getAttribute('aria-selected'),'true');
  const styleGroup=page.getByRole('tab',{name:'弹幕与录制样式',exact:true});
  await styleGroup.waitFor({state:'visible',timeout:5000});
  assert.equal(await styleGroup.getAttribute('aria-selected'),'false');
  await page.getByRole('tab',{name:'更新与关于',exact:true}).click();
  await page.getByRole('button',{name:'检查更新',exact:true}).waitFor({state:'visible',timeout:5000});
  await styleGroup.click();
  assert.equal(await styleGroup.getAttribute('aria-selected'),'true');
  await page.getByRole('button',{name:'调整录制样式',exact:true}).waitFor({timeout:5000});
  record('settings-open');await page.screenshot({path:path.join(out,'settings.png')});
  await page.reload();
  await page.getByRole('button',{name:'设置',exact:true}).waitFor({state:'visible',timeout:10000});
  assert.equal(await page.evaluate(async()=>(await fetch('/api/state')).status),200);
  record('authenticated-reload');
  if(testScrub){
   await materials.hover();
   await page.locator('#material-panel').waitFor({state:'visible',timeout:5000});
   assert.equal(await materials.getAttribute('aria-pressed'),'false');
   await materials.click();
   assert.equal(await materials.getAttribute('aria-pressed'),'true');
   const pictures=await verifyScrubbing(page,out);
   assert.equal(await page.locator('.studio-filmstrip,.timeline-nav-track').count(),0);
   assert.deepEqual(await page.locator('.track-labels span').allTextContents(),['进度条','弹幕密度']);
   assert.equal(await page.locator('.selection-actions .place-marker').innerText(),'标记点');
   record('scrub-before-release',{pictures});
   const messages=page.getByRole('button',{name:'弹幕与礼物',exact:true});
   if(await messages.getAttribute('aria-expanded')!=='true')await messages.click();
   await page.locator('.dock-switch').getByRole('button',{name:'礼物',exact:true}).click();
   await materials.click();
   assert.deepEqual(await page.locator('.dock-switch button').allTextContents(),['弹幕','礼物']);
   assert.equal(await page.locator('.dock-switch [aria-pressed=true]').innerText(),'礼物');
   await page.keyboard.press('Escape');
   assert.equal(await page.locator('#library-panel').isVisible(),false);
   assert.equal(await page.locator('.selection-actions .add-selection + .export-selected').isVisible(),true);
   record('independent-drawers');
  }
  if(process.argv.includes('--auto-post')){
   await verifyAutoPostMenu(page);
   record('auto-post-menu-preview');
  }
 }finally{
  try{await page.screenshot({path:path.join(out,'final-page.png'),timeout:5000});}catch{}
  try{await fs.writeFile(path.join(out,'page.txt'),(await page.locator('body').innerText({timeout:3000})).slice(0,16000));}catch{}
 }
 assert.equal((await fetch(endpoint.origin+'/api/state')).status,401,'Private API must still reject unauthenticated access');
 await fs.writeFile(path.join(out,'verification.json'),JSON.stringify({passed:true,actualDesktop:true,webview2:true,meaningfulUI:true,settingsInteraction:true,authenticatedReload:true,anonymousDenied:true,packagedCapture:verifyWriter,errors:failures},null,2));
 console.log('Actual Windows desktop renders the UI, opens settings and preserves local authentication.');
}catch(error){
 record('failure',{message:error.message});
 await fs.writeFile(path.join(out,'verification.json'),JSON.stringify({passed:false,message:error.message,errors:failures},null,2));
 throw error;
}finally{
 await request({action:'quit',confirmed:true});
 for(let n=0;child&&child.exitCode===null&&n<50;n++)await delay(100);
 // Stop only the executable in this disposable fixture; never a name-wide kill.
 try{await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | Where-Object {$_.ExecutablePath -in @($env:CAIBO_QA_EXE,$env:CAIBO_QA_NODE)} | ForEach-Object {Stop-Process -Id $_.ProcessId -Force}"],{env:{...process.env,CAIBO_QA_EXE:exe,CAIBO_QA_NODE:path.join(root,'程序组件','runtime','node','node.exe')},timeout:10000});}catch{}
 try{await browser?.close();}catch{}
 try{const logs=await fs.readdir(path.join(data,'logs'));for(const name of logs)if(/\.txt$/.test(name))await fs.copyFile(path.join(data,'logs',name),path.join(out,name));}catch{}
 await fs.writeFile(path.join(out,'events.json'),JSON.stringify(events,null,2));
}
