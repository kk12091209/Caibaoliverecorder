#!/usr/bin/env node
// Compare trusted local workbench source trees. Each sample runs in a fresh
// Node process, with a private synthetic recording directory and no recorder.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

const self=fileURLToPath(import.meta.url);
const current=path.resolve(path.dirname(self),'..');
const {values:args}=parseArgs({options:{
  before:{type:'string'},output:{type:'string'},rounds:{type:'string',default:'2'},sample:{type:'string'}
}});
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Interleaved rooms share SQLite rowids. The room check compares each
// session's insertion order. Keep every other field and the full layout order.
const layoutHash=rows=>hash(rows.map(({rowid,...message})=>message));
const clock=t=>`<cbclock at="${t}" input="${500+t}" output="${t}" reliable="1"/>`;
const message=(i,t)=>`<d cb="1" p="${t},1,25,16777215,0,0,14,0">测试 ${i}</d>`;

async function prepare(store,dir,header) {
  for(let n=0;n<8;n++) {
    const id='r'+n, count=n===0?12000:50;
    const file=path.join(dir,id+'.flv'),xml=path.join(dir,id+'.xml');
    const session=store.createSession({id,room:n+100});
    store.run('INSERT INTO sources(id,session,path,xml,start,wall,duration) VALUES(?,?,?,?,0,?,?)',
      id,id,file,xml,session.created,count/50);
    await fs.writeFile(file,header);
    const data=['<i>'];
    for(let i=0;i<count;i++) {
      if(i%50===0)data.push(clock(i/50));
      data.push(message(i,(i+.5)/50));
    }
    await fs.writeFile(xml,data.join('')+clock(count/50));
  }
}

async function drain(store,ingest) {
  const seen=new Set(),read=ingest.readDanmaku.bind(ingest);
  const cpu=process.cpuUsage(),start=performance.now();
  let lastPeerMs,lagMs=0,last=start;
  ingest.readDanmaku=async(source,...rest)=>{
    await read(source,...rest);
    if(source.id!=='r0' && !seen.has(source.id)) {
      seen.add(source.id);
      lastPeerMs=performance.now()-start;
    }
  };
  const timer=setInterval(()=>{
    const now=performance.now();
    lagMs=Math.max(lagMs,now-last-2);
    last=now;
  },2);
  try {
    for(let turn=0;;turn++) {
      assert.ok(turn<100,'Backlog did not drain');
      const tick=performance.now();
      await ingest.tick();
      if(store.get("SELECT count(*) AS n FROM danmaku WHERE session='r0'").n===12000)break;
      await delay(Math.max(0,250-(performance.now()-tick)));
    }
    const drainMs=performance.now()-start,used=process.cpuUsage(cpu);
    await delay(6);
    assert.equal(seen.size,7);
    return {lastPeerMs,drainMs,lagMs,cpuMs:(used.user+used.system)/1000,peakKiB:process.resourceUsage().maxRSS};
  } finally {clearInterval(timer);ingest.readDanmaku=read;}
}

async function sample(directory,dir) {
  const load=file=>import(pathToFileURL(path.resolve(directory,'server',file)));
  const {Store}=await load('store.js'),{Ingestor,FLV_HEADER}=await load('ingest.js');
  const {RenderPipeline}=await load('render-plan.js');
  const store=new Store(dir),ingest=new Ingestor(store);
  try {
    await prepare(store,dir,FLV_HEADER);
    const timings=await drain(store,ingest);
    const rows=store.all('SELECT * FROM danmaku ORDER BY session,rowid');
    assert.equal(rows.length,12350);
    const checks={rooms:hash(rows)};

    // A second population has no clock points. The order of the live
    // overflow and the pending queue must both match the reference.
    const session=store.createSession({id:'late',room:108});
    const source=store.addSource(session.id,path.join(dir,'late.flv'),0,session.created);
    const xml='<i>'+Array.from({length:6000},(_,i)=>message(i,Math.floor(i/50))).join('');
    await fs.writeFile(source.xml,xml);
    const started=performance.now();
    await ingest.readDanmaku(source);
    timings.pendingMs=performance.now()-started;
    const visible=store.all('SELECT text,time,type FROM danmaku WHERE session=? ORDER BY rowid',session.id);
    assert.equal(visible.length,1904);
    // Source UUIDs are fresh on each invocation. Compare stable XML offsets
    // via the pending text, plus order, rather than hashing the generated IDs.
    const held=store.all('SELECT data FROM bili_chat_wait WHERE source=? ORDER BY rowid',source.id)
      .map(row=>{const {text,elapsed}=JSON.parse(row.data);return [text,elapsed];});
    assert.equal(held.length,4096);
    checks.pending=hash([visible,held]);

    const pipeline=new RenderPipeline({store},()=>{});
    const geometry={width:1920,height:1080,style:{size:.6,opacity:100,speed:1,fps:60,areaTop:0,areaHeight:1},
      highlightStyle:{scale:1,showSender:false,color:null}};
    const layout=()=>pipeline.layout('r0',undefined,50,geometry);
    const original=await layout();
    assert.equal(original.length,12000);
    checks.layout=layoutHash(original);
    let total=0;
    for(let i=0;i<3;i++){
      store.run('DELETE FROM danmaku WHERE id=?',rows.find(r=>r.session==='r'+(i+1)).id);
      const begin=performance.now(),latest=await layout();
      total+=performance.now()-begin;
      assert.equal(layoutHash(latest),checks.layout);
    }
    timings.peerCleanupMs=total/3;
    return {checks,timings};
  } finally {ingest.stop();store.close();}
}

function median(values) {
  const sorted=values.toSorted((a,b)=>a-b);
  return (sorted[(sorted.length-1)>>1]+sorted[sorted.length>>1])/2;
}

if(args.sample) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-index-'));
  try {console.log(JSON.stringify(await sample(args.sample,dir)));}
  finally {await fs.rm(dir,{recursive:true,force:true});}
} else {
  assert.ok(args.before && args.output,'Use --before /path/to/previous/live-editor --output /path/to/fresh.json');
  const rounds=Number(args.rounds);
  assert.ok(Number.isInteger(rounds)&&rounds>=1&&rounds<=20);
  const report={node:process.version,platform:process.platform,cpu:os.cpus()[0]?.model,cores:os.availableParallelism(),
    memory:os.totalmem(),before:[],after:[],summary:{},regressions:[]};
  for(const phase of 'abba'.repeat(rounds)) {
    const version=phase==='a'?'before':'after',tree=phase==='a'?path.resolve(args.before):current;
    const raw=execFileSync(process.execPath,['--no-warnings',self,'--sample',tree],{encoding:'utf8',timeout:180000});
    const {checks,timings}=JSON.parse(raw);
    report.checks??=checks;
    assert.deepEqual(checks,report.checks,'The same XML must produce the same messages and layout');
    report[version].push(timings);
  }
  for(const key of Object.keys(report.before[0])) {
    const [before,after]=[report.before,report.after].map(samples=>median(samples.map(r=>r[key])));
    report.summary[key]={before,after};
    if(after>before)report.regressions.push(key);
  }
  await fs.writeFile(args.output,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  console.table(report.summary);
  if(report.regressions.length) {
    console.error('Slower medians. Inspect the samples and repeat in isolation.',report.regressions);
    process.exitCode=1;
  }
}
