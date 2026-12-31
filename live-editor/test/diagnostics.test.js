import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {PassThrough} from 'node:stream';
import {DailyDiagnostics,logDay,safeLog,recordingReason,LOG_MAX_BYTES} from '../server/diagnostics.js';
import {directoryToOpen} from '../server/directories.js';
async function fixture(t,options={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'daily-log-'));let at=Date.parse('2026-10-06T09:00:00+08:00');
  const log=await DailyDiagnostics.open(root,{version:'0.1.8',now:()=>at,...options});
  t.after(async()=>{await log.close();await fs.rm(root,{recursive:true,force:true});});
  return {root,log,set:date=>at=Date.parse(date),advance:ms=>at+=ms,read:day=>fs.readFile(path.join(root,'logs',day+'.txt'),'utf8')};
}
test('day boundaries use Beijing time on every platform',()=>{
  assert.equal(logDay(Date.parse('2026-10-06T15:59:59Z')),'2026-10-06');
  assert.equal(logDay(Date.parse('2026-10-06T16:00:00Z')),'2026-10-07');
});
test('log exists immediately; next use on the eighth finalizes sixth without generating unused seventh',async t=>{
  const f=await fixture(t);await f.log.record('用户操作','停止录制');assert.match(await f.read('2026-10-06'),/停止录制/);
  await f.log.close();f.set('2026-10-08T10:00:00+08:00');
  const next=await DailyDiagnostics.open(f.root,{now:()=>Date.parse('2026-10-08T10:00:00+08:00')});await next.close();
  assert.match(await f.read('2026-10-06'),/下次启动补记/);assert.doesNotMatch(await f.read('2026-10-06'),/未留下正常退出/);
  assert.equal((await fs.readdir(next.directory)).includes('2026-10-07.txt'),false);
});
test('multiple opens append timestamps and cumulative counts to the same day',async t=>{
  const f=await fixture(t);await f.log.record('任务','第一次');await f.log.close();
  const next=await DailyDiagnostics.open(f.root,{now:()=>Date.parse('2026-10-06T21:00:00+08:00')});await next.record('任务','第二次');await next.close();
  const text=await f.read('2026-10-06');assert.match(text,/09:00:00/);assert.match(text,/21:00:00/);assert.match(text,/第一次/);assert.match(text,/第二次/);assert.match(text,/累计事件 4/);
});
test('abrupt stop records only last seen time, and never invents an exact shutdown cause',async t=>{
  const f=await fixture(t);await f.log.tick();
  const next=await DailyDiagnostics.open(f.root,{now:()=>Date.parse('2026-10-08T10:00:00+08:00')});await next.close();f.log.closed=true;
  const text=await f.read('2026-10-06');assert.match(text,/未留下正常退出/);assert.match(text,/最后存活记录/);assert.match(text,/不能据此确定具体原因/);
});
test('a continuously running application rotates across midnight and retains only thirty calendar days',async t=>{
  const f=await fixture(t);
  for(let day=0;day<45;day++){await f.log.record('监控','仍在运行');f.advance(86400000);await f.log.tick();}
  await f.log.close();const files=(await fs.readdir(f.log.directory)).filter(file=>file.endsWith('.txt'));
  assert.equal(files.length,30);assert.match(await f.read('2026-11-20'),/正常退出/);assert.equal(files.includes('2026-10-06.txt'),false);
});
test('repeat storms are coalesced; memory, pending writes and UTF-8 file size remain bounded',async t=>{
  const f=await fixture(t);for(let n=0;n<10000;n++)f.log.record('核心','连接失败',{level:'警告'});
  assert.ok(f.log.queued<=128);await f.log.pending;await f.log.tick();
  const text=await f.read('2026-10-06');assert.ok(text.length<10000);assert.match(text,/已合并/);
  for(let n=0;n<600;n++)await f.log.record('错误',`故障 ${n} `+'中文'.repeat(800),{level:'错误'});
  await f.log.close();const bytes=await fs.readFile(path.join(f.log.directory,'2026-10-06.txt'));
  assert.ok(bytes.length<=LOG_MAX_BYTES);assert.match(bytes.toString('utf8'),/本次关闭汇总/);assert.match(bytes.toString('utf8'),/后台正常退出/);assert.ok(f.log.repeat.size<=256);
});
test('credentials, URLs, user home names and controls are removed from nested error details',()=>{
  const error=new Error('failed https://user:pass@cdn.example/a?token=hidden Authorization: Bearer abc',{cause:Object.assign(new Error('disk /Users/privateperson/Movies/a'),{code:'ENOSPC'})});
  const text=safeLog(error);for(const sensitive of ['user:pass','cdn.example','hidden','abc','privateperson'])assert.equal(text.includes(sensitive),false);
  assert.match(text,/ENOSPC/);assert.match(safeLog('token=abc password=def sessdata=ghi'),/已隐藏/);assert.equal(safeLog('\u0000a\nb').includes('\n'),false);
});
test('an unwritable log disk does not reject recording operations and recovers after permissions return',async t=>{
  let broken=true;
  const io=new Proxy(fs,{get(target,key){if(['writeFile','appendFile'].includes(key))return async(...args)=>{if(broken)throw Object.assign(new Error('disk full'),{code:'ENOSPC'});return target[key](...args);};return target[key];}});
  const f=await fixture(t,{io});await assert.doesNotReject(f.log.record('录制','启动'));assert.match(f.log.lastError,/ENOSPC/);
  broken=false;await f.log.tick();await f.log.record('录制','恢复后启动');assert.match(await f.read('2026-10-06'),/恢复后启动/);
});
test('core pipes preserve split UTF-8 warning lines, ignore informational output and cap giant partial lines',async t=>{
  const f=await fixture(t),stream=new PassThrough();f.log.attach(stream,'B站核心');const buffer=Buffer.from('[WRN] 磁盘写入错误 ENOSPC\n[INF] ordinary\n');
  for(const byte of buffer)stream.write(Buffer.from([byte]));stream.write('[ERR] '+ 'x'.repeat(1000000));stream.end('\n');
  await new Promise(resolve=>stream.once('end',resolve));await f.log.pending;
  const text=await f.read('2026-10-06');assert.match(text,/磁盘写入错误 ENOSPC/);assert.doesNotMatch(text,/ordinary/);assert.ok(text.length<10000);
});
test('录制线路的 HTTP 503 切换和首次有效写入留在运行日志中',async t=>{
  const f=await fixture(t),stream=new PassThrough();
  f.log.attach(stream,'B站核心输出');
  stream.end('[WRN] [42] 录制线路切换：http_stream/flv:cdn-a.example → http_stream/flv:cdn-b.example；原因 HTTP 503；本轮尝试 2/2\n'+
    '[WRN] [42] 录制备线预连失败：http_stream/flv:cdn-a.example；原因 HTTP 503\n'+
    '[INF] [42] 录制备线已就绪：http_stream/flv:cdn-b.example；预收 320000 字节\n'+
    '[INF] [42] 录制主线已按备线限尾：保留 38 帧画面、61 个音频包\n'+
    '[INF] [42] 录制备线接管：http_stream/flv:cdn-b.example；预收 320000 字节\n'+
    '[INF] [42] 录制线路已恢复：http_stream/flv:cdn-a.example → http_stream/flv:cdn-b.example；故障检测至写入 0.150 秒；有效写入间隔 10.200 秒\n');
  await new Promise(resolve=>stream.once('end',resolve));await f.log.pending;
  const text=await f.read('2026-10-06');
  assert.match(text,/线路切换.+HTTP 503/);
  assert.match(text,/备线预连失败.+HTTP 503/);
  assert.match(text,/\[信息\].+备线已就绪.+320000 字节/);
  assert.match(text,/\[信息\].+主线已按备线限尾.+38 帧画面.+61 个音频包/);
  assert.match(text,/\[信息\].+备线接管.+320000 字节/);
  assert.match(text,/\[信息\].+线路已恢复.+0\.150 秒.+10\.200 秒/);
});
test('recording reasons distinguish user intent, core outage, live state and unresolved preparation',()=>{
  assert.match(recordingReason({recordingEnabled:false,streaming:true,error:'timeout'}),/用户未启用/);
  assert.match(recordingReason({platform:'bilibili',autoRecord:true},{biliOnline:false}),/核心未连接/);
  assert.match(recordingReason({platform:'douyin',recordingEnabled:true,streaming:false}),/未检测到开播/);
  assert.match(recordingReason({platform:'douyin',recordingEnabled:true,streaming:true}),/原因暂未确定/);
  assert.match(recordingReason({platform:'douyin',recordingEnabled:true,error:'ENOSPC'}),/ENOSPC/);
  assert.equal(recordingReason({recording:true}),'正在录制');
});
test('desktop opens are counted once per GUI client; recovery helpers are not user opens',async t=>{
  const f=await fixture(t);f.log.desktop('a',1);f.log.desktop('a',1);f.log.desktop('helper',2,'recovery');await f.log.pending;
  assert.equal((await f.read('2026-10-06')).match(/打开应用/g).length,1);
  assert.equal(directoryToOpen({root:f.root,setting:()=>null},{kind:'logs'}),path.join(f.root,'logs'));
});

test('raw known credentials and quoted authentication headers cannot enter the TXT',async t=>{
  const f=await fixture(t);f.log.protectSecret('private-secret-123');await f.log.record('核心','credential private-secret-123');
  await f.log.record('核心','{"Authorization":"Bearer private-auth","Cookie":"private-cookie"}');
  const text=await f.read('2026-10-06');for(const value of ['private-secret-123','private-auth','private-cookie'])assert.equal(text.includes(value),false);
});
test('bounded lifecycle tail retains valid closing records even for maximum-width Unicode',async t=>{
  const f=await fixture(t);for(let n=0;n<200;n++)await f.log.record('桌面','😀'.repeat(1600)+n,{important:true});await f.log.close();
  const bytes=await fs.readFile(path.join(f.log.directory,'2026-10-06.txt'));assert.ok(bytes.length<=LOG_MAX_BYTES);assert.match(bytes.toString('utf8'),/本次关闭汇总/);
});

test('coalesced events retain their identity when one component reports different repeated faults',async t=>{
 const f=await fixture(t);for(let n=0;n<4;n++){await f.log.record('核心','磁盘错误');await f.log.record('核心','网络错误');}await f.log.tick();
 const text=await f.read('2026-10-06');assert.match(text,/磁盘错误（相同记录又出现 3 次/);assert.match(text,/网络错误（相同记录又出现 3 次/);
});

test('danmaku lifecycle logs retain authentication, first comment and reconnect reasons without payloads',async t=>{
  const f=await fixture(t),stream=new PassThrough();f.log.attach(stream,'B站核心输出');
  const lines=[
    '[INF] [DanmakuLifecycle] room=25034104 event=connecting',
    '[INF] [DanmakuLifecycle] room=25034104 event=authenticated synthetic-token-secret',
    '[INF] [DanmakuLifecycle] room=25034104 event=first-comment synthetic-chat-secret',
    '[WRN] [DanmakuLifecycle] room=25034104 event=authentication-rejected code=-101 synthetic-cookie-secret',
    '[WRN] [DanmakuLifecycle] room=25034104 event=heartbeat-timeout',
    '[INF] [DanmakuLifecycle] room=25034104 event=credentials-changed',
    '[INF] unrelated informational protocol payload'
  ];
  const bytes=Buffer.from(lines.join('\n')+'\n');for(const byte of bytes)stream.write(Buffer.from([byte]));stream.end();
  await new Promise(resolve=>stream.once('end',resolve));await f.log.pending;const text=await f.read('2026-10-06');
  for(const message of ['房间 25034104：正在连接弹幕服务器','弹幕认证通过','已收到首条普通弹幕','代码 -101','弹幕心跳回应超时','登录态已变更'])assert.ok(text.includes(message),message);
  for(const secret of ['synthetic-token-secret','synthetic-chat-secret','synthetic-cookie-secret','unrelated informational'])assert.ok(!text.includes(secret));
  assert.match(text,/\[信息\] B站弹幕：房间 25034104：弹幕认证通过/);
  assert.match(text,/\[警告\] B站弹幕：房间 25034104：弹幕心跳回应超时/);
});

test('connection failure keeps only known stages, safe categories, numeric codes and timing',async t=>{
 const f=await fixture(t),stream=new PassThrough();f.log.attach(stream,'B站核心输出');
 const lines=[
  '[WRN] [DanmakuLifecycle] room=1852631778 event=connect-failed code=-352 stage=server-info kind=api elapsed_ms=215 synthetic-api-body-secret',
  '[WRN] [DanmakuLifecycle] room=1852631778 event=connect-failed code=11001 stage=socket kind=dns elapsed_ms=10320 synthetic-socket-secret',
  '[WRN] [DanmakuLifecycle] room=1852631778 event=connect-failed stage=server-info kind=api-paused elapsed_ms=0',
  '[WRN] [DanmakuLifecycle] room=1852631778 event=connect-failed stage=private-phase-secret kind=private-category-secret elapsed_ms=999'
 ];
 const bytes=Buffer.from(lines.join('\n')+'\n');for(const byte of bytes)stream.write(Buffer.from([byte]));stream.end();
 await new Promise(resolve=>stream.once('end',resolve));await f.log.pending;const text=await f.read('2026-10-06');
 assert.match(text,/代码 -352.*阶段：请求弹幕地址.*平台接口返回错误.*0\.2 秒/);
 assert.match(text,/代码 11001.*阶段：连接弹幕线路.*域名解析失败.*10\.3 秒/);
 assert.match(text,/接口保护正在等待恢复.*0\.0 秒/);
 for(const secret of ['synthetic-api-body-secret','synthetic-socket-secret','private-phase-secret','private-category-secret'])assert.ok(!text.includes(secret));
});

test('未开播房间省略常规弹幕连接日志，故障每五分钟汇总且录制故障保留',async t=>{
 const f=await fixture(t),stream=new PassThrough();f.log.rooms([{roomId:42,platform:'bilibili',streaming:false,recording:false}],{biliOnline:true});f.log.attach(stream,'B站核心');
 for(let i=0;i<30;i++)stream.write('[INF] [DanmakuLifecycle] room=42 event=connecting\n[INF] [DanmakuLifecycle] room=42 event=authenticated\n[WRN] [DanmakuLifecycle] room=42 event=heartbeat-timeout\n');
 f.advance(300000);stream.write('[WRN] [DanmakuLifecycle] room=42 event=heartbeat-timeout\n[WRN] 录制进度异常：视频时间停止推进\n');stream.end();await new Promise(resolve=>stream.once('end',resolve));await f.log.pending;
 const text=await f.read('2026-10-06');assert.doesNotMatch(text,/正在连接弹幕服务器|弹幕认证通过/);assert.match(text,/过去 5 分钟 31 次/);assert.match(text,/视频时间停止推进/);
});

test('a pending exit polled every second cannot erase a later live preparation or export result',async t=>{
  const f=await fixture(t);
  const exit=(clients,reason='exit')=>f.log.observe('shutdown',JSON.stringify({
    reason:'收到 '+reason+' 请求',busy:false,background:true,clients,
  }),'信息',{component:'后台退出判定',important:true});
  for(let i=0;i<36000;i++){
    exit(1);f.advance(1000);
    if(i===30000)await f.log.record('预处理','录像 sample，录制时预处理结束，抖音，已提前处理 60 秒',{important:true});
    if(i===31000)await f.log.record('导出性能','导出 sample；平台 抖音；弹幕缓存复用 60 秒',{important:true});
  }
  exit(0);exit(0,'restart');
  await f.log.close();
  const text=await f.read('2026-10-06');
  assert.equal((text.match(/后台退出判定/g)||[]).length,3);
  assert.match(text,/clients":0/);
  assert.match(text,/收到 restart 请求/);
  assert.match(text,/已提前处理 60 秒/);
  assert.match(text,/弹幕缓存复用 60 秒/);
  assert.ok(Buffer.byteLength(text)<8192);
});

test('a pre-upgrade saturated log retains recent export receipts and compact UTF-8 summaries',async t=>{
  const f=await fixture(t);
  const file=path.join(f.log.directory,'2026-10-06.txt');
  const intro=await f.read('2026-10-06');
  const old='[2026-10-06 01:00:00.000 +08:00] [信息] 后台退出判定：{"reason":"收到 exit 请求"}\n';
  const note='[2026-10-06 09:01:00.000 +08:00] [信息] 导出性能：导出 old；弹幕缓存复用 0 秒\n';
  const left=LOG_MAX_BYTES-Buffer.byteLength(intro+note);
  const over=old.repeat(Math.floor(left/Buffer.byteLength(old)));
  await fs.writeFile(file,intro+note+over);
  await f.log.record('预处理','录像 test，录制时预处理结束，已提前处理 60 秒',{important:true});
  await f.log.record('导出性能','导出 new；弹幕缓存复用 60 秒',{important:true});
  for(let i=0;i<320;i++)await f.log.record('后台状态',String(i)+'📷'.repeat(700),{important:true});
  await f.log.close();
  const bytes=await fs.readFile(file);
  assert.ok(bytes.length<=LOG_MAX_BYTES);
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  assert.match(text,/后台启动/);
  assert.match(text,/导出 old/);
  assert.match(text,/已提前处理 60 秒/);
  assert.match(text,/导出 new；弹幕缓存复用 60 秒/);
  assert.equal((text.match(/文件达到上限/g)||[]).length,1);
  assert.doesNotMatch(text,/\uFFFD/);
  assert.match(text,/本次关闭汇总/);
});
