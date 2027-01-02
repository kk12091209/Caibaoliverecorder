// Conditional event replay. Diagnostic files contain totals and *some* stop
// times, not per-second telemetry. Never treat inferred ticks as measurements.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {LivePreparationPolicy} from '../server/live-preparation-policy.js';

export const examples=[
  {platform:'B站',duration:10581.8,prepared:150,busy:82,parked:8735,foreground:704,wait:737,loop:32,index:0,
    yields:[[278,'foreground'],[296,'foreground'],[302,'foreground'],[381,'event-loop-pressure'],[1187,'foreground']]},
  {platform:'抖音',duration:3618.215,prepared:960,busy:210,parked:2537,foreground:0,wait:187,loop:8,index:1,yields:[],reused:960,remaining:2658.217,renderMs:1035929}
];

const number=(line,pattern)=>Number(pattern.exec(line)?.[1]??0);
const date=line=>Date.parse(line.slice(1,24).replace(' ','T')+'+08:00');
export async function extractCases(paths){
  const rows=(await Promise.all(paths.map(path=>readFile(path,'utf8')))).flatMap(log=>log.split(/\r?\n/));
  return examples.map(example=>{
    const index=rows.findIndex(line=>line.includes('录制时预处理结束，整场')&&
      line.includes('平台 '+example.platform+'，')&&line.includes('录像时长 '+Math.round(example.duration)+' 秒'));
    assert.ok(index>=0,'Missing recording summary '+example.platform);
    const line=rows[index],id=/预处理：录像 ([\w-]+)/.exec(line)?.[1];
    assert.ok(id&&line.includes('触发保护 主线程响应延迟'));
    const result={platform:example.platform,prepared:number(line,/已提前处理 (\d+) 秒/),
      busy:number(line,/后台处理约 (\d+) 秒/),parked:number(line,/保护停用约 (\d+) 秒/),
      foreground:number(line,/前台占用约 (\d+) 秒/),wait:number(line,/异常冷却约 (\d+) 秒/),
      loop:number(line,/主线程响应延迟约 (\d+) 秒/),index:number(line,/索引写入延迟约 (\d+) 秒/),yields:[]};
    if(example.platform==='B站'){
      const close=rows.slice(0,index).findLast(row=>row.includes('FileClosed；媒体时长 '+example.duration+' 秒'));
      assert.ok(close&&line.includes('主线程恢复后试跑未通过'));
      result.duration=number(close,/媒体时长 ([\d.]+) 秒/);
      const begin=date(close)-1000*number(close,/打开至关闭 ([\d.]+) 秒/);
      for(const row of rows.slice(0,index)){
        if(!row.includes('录像 '+id+'；让位 '))continue;
        const type=/让位 (foreground|event-loop-pressure)/.exec(row)?.[1];
        if(type)result.yields.push([Math.round((date(row)-begin)/1000),type]);
      }
    }else{
      const queue=rows.find(row=>row.includes('录像 '+id+'；导出 '));
      const job=/；导出 ([\w-]+)：/.exec(queue)?.[1];
      const done=job&&rows.find(row=>row.includes('导出性能：导出 '+job+'；完成'));
      assert.ok(done);
      result.duration=number(done,/；时长 ([\d.]+) 秒/);
      result.reused=number(done,/弹幕缓存复用 ([\d.]+) 秒/);
      result.remaining=number(done,/待绘制 ([\d.]+) 秒/);
      result.renderMs=number(done,/渲染 (\d+) ms/);
      assert.ok(result.remaining>0&&result.renderMs>0);
    }
    assert.ok(result.duration>result.prepared&&result.prepared>0&&result.busy>0&&result.parked>0);
    return result;
  });
}

// Distribute the ambiguous time in explicit, reproducible scenarios. The B
// recording has three closely spaced previews, then a long foreground hold.
// The exact end times, other incidents and load readings are NOT in the log.
// The Douyin case has one second of index pressure with no event timestamp.
export function inferredTrace(log){
  const parkedAt=Math.round(log.duration-log.parked);
  if(log.platform==='B站'){
    const [a,b,c,loss,last]=log.yields.map(([t])=>t);
    // Only the starts are known. Leave two short gaps for the two recorded
    // restarts. Allocate the remaining foreground total to the last preview.
    const lastEnd=last+log.foreground-(b-2-a)-(c-1-b)-31;
    assert.ok(lastEnd>last&&c+31<loss);
    return {foreground:[[a,b-2],[b,c-1],[c,c+31],[last,lastEnd]],
      spikes:[loss,loss+60,loss+180],raisedLoad:[loss+480,last-67],index:[],parkedAt};
  }
  return {foreground:[],index:[145],spikes:[Math.round(parkedAt*.57),parkedAt-2],parkedAt};
}

const contains=([a,b],second)=>a<=second&&second<b;
const eligible=(time,tail,step)=>Math.floor(Math.max(0,time-tail)/step)*step;
const percent=(v,d)=>Math.round(v/d*10000)/100;

// Calibration intentionally uses only the original recording. A duration of
// 11.6 s fits its five known interruption times and 150 s of published
// blocks on the old policy. No timing is known beyond the long hold.
// Keep 82 / 5 s as a pessimistic sensitivity case, not measured throughput.
export const fittedCost=log=>log.platform==='B站'?11.6:log.busy*30/log.prepared;
// Douyin recorded the sum of parallel export render times. Use it only for
// cost sensitivity. It cannot reveal a live worker's real single-job speed.
export const slowCost=log=>log.renderMs?log.renderMs*.03/log.remaining:log.busy*30/log.prepared;

// Process synthetic writer signals through actual evaluate / start / finish.
// No cache credit for pending or interrupted work. Sampling is once per
// second. A completed encoder is debited at its exact simulated finish time.
export async function replay(log,options={}){
  const {Policy=LivePreparationPolicy,trace=inferredTrace(log),pattern='recovered',
    cost=pattern==='slow'?slowCost(log):fittedCost(log),telemetry,collect=false,device='windows-native'}=options;
  const epoch=10_000_000,events=[],waits={},samples=[];
  let now=epoch,active,prepared=0,accelerated=0,attempts=0,passed=0,interrupted=0,resource,shorter=0;
  const policy=new Policy({now:()=>now,resources:async()=>resource});
  const record=(event,token,extra={})=>events.push({at:(now-epoch)/1000,event,prepared,
    ...(token?.loopTrial||token?.writeTrial?{trial:true,kind:token.resting?'idle':token.writeTrial?'write':'loop'}:{}),...extra});
  function finish(success,at,reason){
    const {token,ceiling,end}=active;
    now=epoch+at;
    const completed=success?token.blockSeconds:0;
    assert.ok(!success||at===end&&prepared+completed<=ceiling&&at<=log.duration*1000);
    if(!success)interrupted++;
    prepared+=completed;
    if(token.catchUp)accelerated+=completed;
    if(token.shortened)shorter+=completed;
    const pendingSeconds=Math.max(0,eligible(at/1000,90,token.blockSeconds)-prepared);
    assert.ok(policy.finish(token,{outcome:success?'success':'interrupted',completedSeconds:completed,
      pendingSeconds,elapsedMs:now-token.startedAt,reason}));
    if(token.recovered)passed++;
    if(token.loopTrial||token.writeTrial||!success||collect)record(success?'published':'interrupted',token,
      {reason:token.trialReason||reason,passed:!!token.recovered,delay:token.retryMs});
    active=null;
  }
  for(let t=0;t<log.duration;t++){
    if(active&&active.end<=t*1000)finish(true,active.end);
    now=epoch+t*1000;
    const after=t-trace.parkedAt;
    const foreground=trace.foreground.some(interval=>contains(interval,t));
    const extra=after>=0&&pattern==='waves'?after%600:-1;
    const pressure=trace.spikes.includes(t);
    const index=trace.index.includes(t);
    const sampled=t<12?0:12+10*Math.floor((t-12)/10);
    resource={supported:true,source:device,cores:8,totalMemoryBytes:16*1024**3,
      availableMemoryBytes:6*1024**3,acPower:true,lowPowerMode:false,
      cpuUsage:t<12 ? undefined : trace.raisedLoad&&contains(trace.raisedLoad,sampled) ? .37 : .18,
      sampledAt:epoch+sampled*1000,...(device==='macos-native'?{thermal:'nominal'}:{})};
    const c={recordingIdentity:'replay',recordingCount:1,recordingHealthy:true,recordingState:'healthy',
      generation:1,writerSource:'fixture',writerCheckedAt:now,writerAdvancedAt:now-80,
      outputAdvancedAt:now-80,ioSettledAt:now-150,indexPending:false,sourceReady:t>=102,sourceSeconds:t,
      loopDelayMs:pressure?1100:extra===305?600:22,recordingWriteHealthy:!index,writeLatencyMs:5,
      indexWriteLatencyMs:index?650:30,ingestLagMs:0,hardwareAvailable:true,foreground:foreground||extra>=0&&extra<25};
    if(after>=0&&pattern==='unsafe')Object.assign(c,{indexPending:true,ingestLagMs:17000,ioSettledAt:undefined});
    if(pattern==='no-ack')delete c.ioSettledAt;
    if(telemetry)telemetry({t,context:c,resource,trace});
    const answer=await policy.evaluate(c);
    const tail=answer.tailSeconds,ceiling=eligible(t,tail,answer.blockSeconds||30);
    assert.equal(tail,90);
    const key=answer.allowed&&prepared>=ceiling?'tail':answer.reason;
    waits[key]=(waits[key]||0)+1;
    if(collect&&t%60===0)samples.push([t,prepared,key]);
    if(active&&answer.urgent)finish(false,t*1000,answer.reason);
    if(!answer.allowed||prepared>=ceiling)continue;
    assert.ok(!active&&c.recordingWriteHealthy&&!c.foreground);
    const token=policy.start('replay');
    assert.ok(token&&token.blockSeconds===30);
    const seconds=Math.max(t<trace.parkedAt?fittedCost(log):cost,answer.pace?.readRate?30/answer.pace.readRate+.5:0);
    active={token,ceiling,end:t*1000+Math.ceil(seconds*1000)};
    if(token.loopTrial||token.writeTrial)attempts++;
    if(token.loopTrial||token.writeTrial||collect)record('start',token,{seconds,rate:answer.pace?.readRate,
      budget:token.budgetMs,failures:policy.state('replay').failures,shortened:token.shortened});
  }
  if(active)finish(active.end<=log.duration*1000,Math.min(active.end,log.duration*1000),'stop');
  assert.ok(prepared<=eligible(log.duration,90,30));
  return {pattern,cost,prepared,percent:percent(prepared,log.duration),accelerated,shorter,attempts,passed,interrupted,
    waits,events,...(collect?{samples}:{})};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const {values,positionals}=parseArgs({allowPositionals:true,options:{baseline:{type:'string'},detail:{type:'boolean'}}});
  const cases=positionals.length?await extractCases(positionals):examples;
  const builds={};
  if(values.baseline)builds.baseline=(await import(pathToFileURL(resolve(values.baseline,'live-preparation-policy.js')))).LivePreparationPolicy;
  builds.candidate=LivePreparationPolicy;
  const results=[];
  for(const log of cases){
    const scenario={log,trace:inferredTrace(log),runs:[]};
    for(const [build,Policy] of Object.entries(builds)){
      for(const pattern of ['recovered','slow','waves','unsafe','no-ack']){
        const simulation=await replay(log,{Policy,pattern,collect:values.detail});
        scenario.runs.push({build,...simulation});
      }
    }
    results.push(scenario);
  }
  console.log(JSON.stringify(results,null,2));
}
