import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const LOG_MAX_BYTES=512*1024;
const LOG_RETENTION_DAYS=30;
const stamp=ms=>new Date(ms+8*3600000).toISOString().replace('T',' ').replace('Z',' +08:00');
export const logDay=ms=>stamp(ms).slice(0,10);
// No request bodies, cookies, chat text or stream URLs are intentionally logged.
// This is a second defence for errors originating in third-party components.
export function safeLog(value,depth=0,secrets=[]){
  if(value instanceof Error){const detail=`${safeLog(value.name,depth,secrets)}${value.code?' ['+safeLog(value.code,depth,secrets)+']':''}${value.cause?.code?' [原因 '+safeLog(value.cause.code,depth,secrets)+']':''}: ${safeLog(value.message,depth,secrets)}`;return (detail+(value.cause&&depth<2?'；原因：'+safeLog(value.cause,depth+1,secrets):'')).slice(0,1600);}
  let text=String(value??'');for(const secret of secrets)text=text.replaceAll(secret,'[已隐藏]');
  text=text.replace(/\x1b\[[0-9;]*m/g,'').replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi,'[链接已隐藏]')
    .replace(/(?:authorization["']?\s*[:=]\s*["']?\s*(?:basic|bearer)?|cookie["']?\s*[:=]|set-cookie["']?\s*[:=])[^\r\n]*/gi,'[认证信息已隐藏]')
    .replace(/((?:password|passwd|token|secret|sessdata|bili_jct|sessionid|credential|signature|access[_-]?key)\s*["']?\s*[:=]\s*)[^\s,;，；]+/gi,'$1[已隐藏]')
    .replace(/(?:\/Users\/[^/\s]+|[A-Za-z]:\\Users\\[^\\\s]+)/g,'[用户目录]')
    .replace(/[\x00-\x1f\x7f]+/g,' ');
  return text.slice(0,1600);
}
export function recordingReason(room,{biliOnline=true}={}){
  if(room.recordingEnabled!==false&&room.recordingHealth?.message)return room.recordingHealth.message;
  if(room.recording)return '正在录制';
  if(room.recordingEnabled===false)return '用户未启用录制或已停止；不会自动开始';
  if(room.error)return `录制或平台连接异常：${safeLog(room.error)}`;
  if((!room.platform||room.platform==='bilibili')&&!biliOnline)return 'B站录制核心未连接；正在重连，暂时无法确认开播状态';
  if(room.streaming!==true)return '当前未检测到开播；保持监控';
  if(room.recordingEnabled!==true&&room.autoRecord!==true&&room.autoRecordForThisSession!==true)return '未开启自动录制，也未启动本场录制';
  return '已开播且录制已启用，但尚未观察到录制；可能正在准备或重试，原因暂未确定';
}

// Reclaim space in one pass instead of rewriting a nearly full file on every
// few events. Preserve whole lines, recent preparation/export outcomes and
// the latest lifecycle tail. Old builds could log one exit decision a second.
function compactLog(text,line,limit) {
  const records=text.split('\n');
  const header=records.splice(0,5).join('\n')+'\n[汇总] 文件达到上限；中间部分记录已省略。\n';
  let room=Math.floor(limit*.75)-Buffer.byteLength(header+line);
  if(room<0)return Buffer.byteLength(header+line)<=limit?header+line:line;
  const selected=new Set();
  let priority=Math.floor(room/2);
  for(let i=records.length-1;i>=0&&priority>0;i--){
    const row=records[i];
    if(!/\] (?:导出性能：|预处理：录像 .*录制时预处理|后台启动；|应用持续运行，)/.test(row))continue;
    const size=Buffer.byteLength(row)+1;
    if(size>priority)break;
    priority-=size;room-=size;selected.add(i);
  }
  let lastExit;
  for(let i=records.length-1;i>=0&&room>0;i--){
    const row=records[i];
    if(!row||selected.has(i)||row.startsWith('[汇总] 文件达到上限'))continue;
    const exit=row.indexOf('] 后台退出判定：');
    if(exit!==-1){
      const state=row.slice(exit);
      if(state===lastExit)continue;
      lastExit=state;
    }
    const size=Buffer.byteLength(row)+1;
    if(size>room)break;
    room-=size;selected.add(i);
  }
  return header+records.filter((_,i)=>selected.has(i)).map(row=>row+'\n').join('')+line;
}

export class DailyDiagnostics{
  static async open(root,options={}){
    const log=new DailyDiagnostics(root,options);await log.initialize();return log;
  }
  constructor(root,{now=Date.now,io=fs,version='unknown',buildId='',maxBytes=LOG_MAX_BYTES,retentionDays=LOG_RETENTION_DAYS}={}){
    Object.assign(this,{now,io,version,buildId,maxBytes,retentionDays});
    this.directory=path.join(root,'logs');this.stateFile=path.join(this.directory,'.daily-state.json');
    this.pending=Promise.resolve();this.queued=0;this.dropped=0;this.repeat=new Map();this.observed=new Map();this.desktops=new Map();this.roomStates=new Map();this.offlineChat=new Map();
    this.secrets=new Set();this.lastError='';this.closed=false;this.day=logDay(now());this.started=now();this.counts={events:0,warnings:0,errors:0};
  }
  protectSecret(value){if(typeof value==='string'&&value.length>=8&&this.secrets.size<16)this.secrets.add(value);}
  redact(value){return safeLog(value,0,this.secrets);}
  enqueue(task,important=false){
    if(this.queued>=(important?144:128)){this.dropped++;return this.pending;}
    this.queued++;
    this.pending=this.pending.then(task).catch(error=>{this.lastError=this.redact(error);}).finally(()=>this.queued--);
    return this.pending;
  }
  async initialize(){
    await this.enqueue(async()=>{
      await this.io.mkdir(this.directory,{recursive:true,mode:0o700});
      let previous;try{previous=JSON.parse(await this.io.readFile(this.stateFile,'utf8'));}catch{}
      if(previous&&/^\d{4}-\d{2}-\d{2}$/.test(previous.day)){
        if(previous.day===this.day&&previous.counts)this.counts={events:Number(previous.counts.events)||0,warnings:Number(previous.counts.warnings)||0,errors:Number(previous.counts.errors)||0};
        if(previous.clean===false)await this.append(previous.day,`[${stamp(this.now())}] [警告] 上次运行未留下正常退出记录；最后存活记录：${safeLog(previous.lastSeen)}。可能是强制结束、断电或进程异常，不能据此确定具体原因。下次启动补记。\n`,true);
        if(previous.day!==this.day)await this.append(previous.day,`[${stamp(this.now())}] [汇总] 下次启动补记：该使用日已结束；累计事件 ${Number(previous.counts?.events)||0}，警告 ${Number(previous.counts?.warnings)||0}，错误 ${Number(previous.counts?.errors)||0}。\n`,true);
      }
      await this.prune();
      await this.writeState(false);
      await this.append(this.day,`[${stamp(this.now())}] [信息] 后台启动；版本 ${safeLog(this.version)}；系统 ${process.platform}/${process.arch}；Node ${process.versions.node}；PID ${process.pid}。\n`,true);
    });
    return this;
  }
  async append(day,line,important=false){
    if(Buffer.byteLength(line)>4096){const prefix=Buffer.from(line).subarray(0,4000).toString('utf8');line=prefix+'…（长记录已截断）\n';}
    const file=path.join(this.directory,`${day}.txt`);
    let size=0;try{size=(await this.io.stat(file)).size;}catch(e){if(e.code!=='ENOENT')throw e;}
    if(!size){const header=`菜播·录包机运行日志 — ${day}（北京时间 UTC+8）\n仅记录状态、操作和错误；不记录弹幕正文、认证信息或直播流链接。\n文件最多 512 KiB；密集重复记录合并，超过上限会省略普通记录。\n\n`;await this.io.writeFile(file,header,{mode:0o600});size=Buffer.byteLength(header);}
    const bytes=Buffer.byteLength(line),limit=important?this.maxBytes:this.maxBytes-16384;
    if(size+bytes>limit){
      if(!important){this.dropped++;return;}
      const next=compactLog(await this.io.readFile(file,'utf8'),line,this.maxBytes);
      const temporary=path.join(this.directory,'.daily-'+randomUUID()+'.tmp');
      try {
        await this.io.writeFile(temporary,next,{flag:'wx',mode:0o600});
        await this.io.rename(temporary,file);
      }catch(error){
        if(error.code!=='EEXIST')await this.io.rm(temporary,{force:true}).catch(()=>{});
        throw error;
      }
      return;
    }
    await this.io.appendFile(file,line,{mode:0o600});
  }
  async writeState(clean){
    await this.io.mkdir(this.directory,{recursive:true,mode:0o700});
    const temporary=this.stateFile+'.next';
    await this.io.writeFile(temporary,JSON.stringify({day:this.day,started:stamp(this.started),lastSeen:stamp(this.now()),clean,counts:this.counts}),{mode:0o600});
    await this.io.rename(temporary,this.stateFile);this.lastError='';
  }
  async prune(){
    const cutoff=logDay(this.now()-(this.retentionDays-1)*86400000);
    for(const name of await this.io.readdir(this.directory))if(/^\d{4}-\d{2}-\d{2}\.txt$/.test(name)&&name.slice(0,10)<cutoff)await this.io.unlink(path.join(this.directory,name));
  }
  async rotate(day){
    if(day===this.day)return;
    await this.flushRepeats();await this.summary('跨日汇总');
    this.day=day;this.counts={events:0,warnings:0,errors:0};this.repeat.clear();
    await this.prune();await this.writeState(false);
    const build = this.buildId ? ` 版本 ${this.redact(this.version)}，构建 ${this.redact(this.buildId)}。` : '';
    await this.append(day,`[${stamp(this.now())}] [信息] 应用持续运行，已切换到当天日志。${build}\n`,true);
  }
  record(component,message,{level='信息',important=false}={}){
    if(this.closed)return this.pending;
    const at=this.now(),day=logDay(at),text=this.redact(message),source=this.redact(component).slice(0,80);
    return this.enqueue(async()=>{
      await this.rotate(day);this.counts.events++;if(level==='警告')this.counts.warnings++;if(level==='错误')this.counts.errors++;
      const key=source+'|'+level+'|'+text,previous=this.repeat.get(key);
      if(previous&&at-previous.at<60000&&!important){previous.count++;return;}
      if(previous?.count)await this.append(day,`[${stamp(at)}] [${level}] ${source}：${text}（此前相同记录重复 ${previous.count} 次）。\n`);
      if(this.repeat.size>=256&&!this.repeat.has(key)){await this.flushRepeats();this.repeat.clear();}
      this.repeat.set(key,{at,count:0,source,level,text});
      await this.append(day,`[${stamp(at)}] [${level}] ${source}：${text}\n`,important);
    },important);
  }
  async flushRepeats(){
    for(const item of this.repeat.values())if(item.count){await this.append(this.day,`[${stamp(this.now())}] [${item.level}] ${item.source}：${item.text}（相同记录又出现 ${item.count} 次，已合并）。\n`);item.count=0;}
  }
  async summary(label){
    await this.append(this.day,`[${stamp(this.now())}] [汇总] ${label}：累计事件 ${this.counts.events}，警告 ${this.counts.warnings}，错误 ${this.counts.errors}；队列或文件上限省略 ${this.dropped} 条。\n`,true);this.dropped=0;
  }
  desktop(client,pid,kind='desktop'){
    if(kind!=='desktop'||this.desktops.has(client))return;
    if(this.desktops.size>=64)this.desktops.delete(this.desktops.keys().next().value);
    this.desktops.set(client,pid);this.record('桌面','打开应用；PID '+pid,{important:true});
  }
  observe(key,message,level='信息',{component='状态变化',important=false}={}){
    const day=logDay(this.now());if(this.observedDay!==day){this.observedDay=day;this.observed.clear();}
    if(this.observed.get(key)===message)return;
    if(this.observed.size>=256&&!this.observed.has(key))this.observed.delete(this.observed.keys().next().value);
    this.observed.set(key,message);this.record(component,message,{level,important});
  }
  rooms(rooms,context){
    this.roomStates=new Map(rooms.filter(room=>(!room.platform||room.platform==='bilibili')).map(room=>[String(room.roomId),context?.biliOnline===false?undefined:room.streaming===true||room.recording===true]));
    const keep=new Set();
    for(const room of rooms.slice(0,64)){
      const id=`room:${room.platform||'bilibili'}:${room.roomId}`;keep.add(id);
      const reason=recordingReason(room,context);
      this.observe(id,`${room.platform==='xiaohongshu'?'小红书':room.platform==='douyin'?'抖音':'B站'}直播间 ${room.roomId}：${reason}${room.chatError?`；弹幕：${safeLog(room.chatError)}`:''}`,room.error||room.recordingHealth?'警告':'信息');
    }
    for(const key of this.observed.keys())if(key.startsWith('room:')&&!keep.has(key))this.observed.delete(key);
  }
  tick(){
    if(this.closed)return this.pending;
    return this.enqueue(async()=>{await this.rotate(logDay(this.now()));await this.flushRepeats();await this.writeState(false);});
  }
  close(message='后台正常退出；全部操作已结束'){
    return this.closePromise??=(async()=>{
      await this.pending;
      await this.record('退出',message,{important:true});this.closed=true;
      await this.enqueue(async()=>{await this.flushRepeats();await this.summary('本次关闭汇总');await this.writeState(true);});
    })();
  }
  // Decode chunks incrementally, cap partial lines, and retain warnings/errors only.
  attach(stream,component){
    if(!stream?.on)return;
    const decoder=new StringDecoder('utf8');let line='';
    const lifecycle={connecting:'正在连接弹幕服务器',authenticated:'弹幕认证通过','first-comment':'已收到首条普通弹幕',disconnected:'弹幕连接已断开','remote-closed':'弹幕服务器关闭连接，等待重连','credentials-changed':'登录态已变更，重新认证','connect-failed':'弹幕连接失败，等待重连','authentication-rejected':'弹幕认证被拒绝，等待重连','authentication-invalid':'弹幕认证回应无效，等待重连','authentication-timeout':'弹幕认证等待超时，等待重连','heartbeat-timeout':'弹幕心跳回应超时，等待重连','send-failed':'弹幕发送心跳失败，等待重连','receive-failed':'弹幕接收异常，等待重连','message-invalid':'忽略格式异常的弹幕'};
    const info=new Set(['connecting','authenticated','first-comment','disconnected','credentials-changed']);
    const stages={'server-info':'请求弹幕地址',socket:'连接弹幕线路',authentication:'弹幕认证',heartbeat:'首次心跳'};
    const kinds={api:'平台接口返回错误',http:'HTTP 请求被拒绝','api-paused':'接口保护正在等待恢复',dns:'域名解析失败',socket:'网络连接失败',timeout:'请求超时',tls:'安全连接失败',websocket:'WebSocket 连接失败',network:'网络请求失败','invalid-response':'平台回应格式异常',unknown:'未分类连接错误'};
    const emit=()=>{
      const event=/\[DanmakuLifecycle\] room=(\d{1,10}) event=([a-z-]+)(?: code=(-?\d{1,10}))?(?:\s|$)/.exec(line);
      // Retain only known state fields. The rest of a core line may contain
      // protocol payloads; do not promote arbitrary informational output.
      if(event&&Object.hasOwn(lifecycle,event[2])){
        if(this.roomStates.get(event[1])===false&&event[2]!=='credentials-changed'){
          if(!info.has(event[2])){
            const key=event[1]+':'+event[2],old=this.offlineChat.get(key)||{count:0,at:this.now()};old.count++;
            if(this.now()-old.at>=300000){this.record('B站待播监控',`房间 ${event[1]}：${lifecycle[event[2]]}；过去 5 分钟 ${old.count} 次，已限频重试`,{level:'警告'});old.count=0;old.at=this.now();}
            if(this.offlineChat.size>=128&&!this.offlineChat.has(key))this.offlineChat.delete(this.offlineChat.keys().next().value);
            this.offlineChat.set(key,old);
          }
          line='';return;
        }

        const detail=/\bstage=([a-z-]+) kind=([a-z-]+) elapsed_ms=(\d{1,10})(?:\s|$)/.exec(line);
        const known=event[2]==='connect-failed'&&detail&&Object.hasOwn(stages,detail[1])&&Object.hasOwn(kinds,detail[2]);
        const context=known?`；阶段：${stages[detail[1]]}；原因：${kinds[detail[2]]}；本次耗时 ${(Number(detail[3])/1000).toFixed(1)} 秒`:'';
        this.record('B站弹幕',`房间 ${event[1]}：${lifecycle[event[2]]}${event[3]===undefined?'':`（代码 ${event[3]}）`}${context}`,{level:info.has(event[2])?'信息':'警告'});
      }
      else if(/录制线路已恢复|录制备线(?:已就绪|接管)|录制主线已按备线限尾/.test(line)){
        this.record(component,line,{important:true});
      }
      else if(/\b(?:warn|error|fatal|exception|WRN|ERR|FTL)\b|失败|异常|错误/i.test(line)){
        const offlineRoom=/\] \[(\d{1,10})\] .*连接弹幕服务器时出错/.exec(line);
        if(offlineRoom&&this.roomStates.get(offlineRoom[1])===false){line='';return;}
        // A compact identity coalesces changing elapsed times/stack traces.
        const important=/录制进度异常|录制时发生IO错误|录制线路切换|录制备线预连失败|磁盘.*(?:不足|满)|ENOSPC|有效录制.*恢复/.test(line);
        const text=line.replace(/^\[\d{2}:\d{2}:\d{2} [^\]]+\]\s*/, '').replace(/([0-9]+(?:\.[0-9]+)?) 秒/g,'若干秒');
        this.record(component,important?line:text,{level:'警告',important});
      }
      line='';
    };
    const consume=text=>{const fragments=text.split('\n');for(let n=0;n<fragments.length;n++){line+=fragments[n].slice(0,Math.max(0,4096-line.length));if(n<fragments.length-1)emit();}};
    stream.on('data',chunk=>consume(decoder.write(chunk)));stream.on('end',()=>{consume(decoder.end());emit();});
  }
}
