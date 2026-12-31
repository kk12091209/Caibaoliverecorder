import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../server/store.js';
import { Ingestor } from '../server/ingest.js';
import { BilibiliPlatform } from '../server/bilibili-platform.js';
import { activeCapture, captureLease, entry, receipt } from '../server/bili-capture-channel.js';
import { tags } from '../server/storage-files.js';
import { retime, timestamp } from '../server/flv-clock.js';
import { listenLocal } from '../server/local-endpoint.js';
import { loopbackCapture } from './helpers/bili-capture-process.mjs';

async function wait(test,ms=10000) {
  const end=performance.now()+ms;
  while (!await test()) {
    if (performance.now()>end) assert.fail('Timeout: '+String(test).slice(0,180));
    await delay(25);
  }
}

async function workspace(t) {
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'独立录制 进程-'));
  const store=new Store(root);
  const active=[];
  const create=({bilibiliEngine='caibo',lifecycle, ...options}={})=>{
    const platform = new BilibiliPlatform(store,{port:0,bilibiliEngine,...options,lifecycle:{
      findOwned:async()=>null,healthMs:60000,startupMs:12000,...lifecycle}});
    active.push(platform);
    return platform;
  };
  t.after(async()=>{
    try {
      for (const platform of active.reverse()) {
        if (platform.closed) continue;
        try { if (platform.online) await platform.stopForExit(await platform.roomsForExit()); }
        finally { platform.close(); }
      }
      const owner=activeCapture(root);
      if (owner) {
        const rescue=create();
        try {
          if (await rescue.start()) await rescue.stopForExit(await rescue.roomsForExit());
        } finally { rescue.close(); }
      }
      assert.equal(activeCapture(root),null);
    } finally {
      store.close();
      if (!activeCapture(root)) await fs.rm(root,{recursive:true,force:true,maxRetries:3});
    }
  });
  return {root,store,create};
}

test('independent Node worker runs without a legacy executable, authenticates reattachment, exits and releases its lease', {timeout:40000},async t=>{
  const {root,store,create}=await workspace(t);
  let launches=0;
  const guarded = (executable,args,options)=>{
    launches++;
    assert.equal(executable,process.execPath);
    assert.deepEqual(args,[entry]);
    assert(!JSON.stringify(options).includes(store.setting('bili-capture-secret')));
    assert.equal(options.env.RECORDER_PATH,undefined);
    return spawn(executable,args,options);
  };
  const first=create({lifecycle:{spawn:guarded},credentials:{get:()=> 'SESSDATA=only-a-fixture'}});
  assert(await first.start(),first.error);
  assert.equal(first.credentialStatus.applied,true);
  const owner=activeCapture(root);
  assert.equal(first.capture.owner.pid,owner.pid);
  assert.deepEqual(await first.api('room'),[]);
  assert(!JSON.stringify(owner).includes('only-a-fixture'));
  const key=store.setting('bili-capture-secret');
  assert(!JSON.stringify(owner).includes(key));
  assert(!(await fs.readFile(path.join(root,'originals','config.json'),'utf8')).includes('only-a-fixture'));
  first.close();

  const stale=create({executable:path.join(root,'missing'),bilibiliEngine:'legacy',lifecycle:{spawn:guarded}});
  store.setting('bili-capture-secret',randomBytes(32).toString('hex'));
  try {
    assert.equal(await stale.start(),false);
    assert.equal(await stale.stopIdle(),false);
    await assert.rejects(stale.stopForExit([]),/独立录制进程/);
    assert.equal(activeCapture(root).pid,owner.pid);
  } finally { store.setting('bili-capture-secret',key); stale.close(); }

  const next=create({executable:path.join(root,'missing'),bilibiliEngine:'legacy',lifecycle:{spawn:guarded}});
  assert(await next.start(),next.error);
  assert.equal(next.capture.owner.pid,owner.pid);
  assert.equal(launches,1);
  assert.equal(await next.stopIdle(),true);
  assert.equal(activeCapture(root),null);
  next.close();
  const last=create({lifecycle:{spawn:guarded}});
  assert(await last.start(),last.error);
  assert.notEqual(last.ownedEndpoint.instance,owner.instance);
  await last.stopForExit([]);
  assert.equal(launches,2);
  assert.equal(activeCapture(root),null);
});

test('an owned legacy process wins on migration and the independent worker is not spawned alongside it',async t=>{
  const {root,create}=await workspace(t);
  let calls=0, launches=0, stops=0;
  const recorder=create({executable:path.join(root,'fake-core'),lifecycle:{
    spawn(){ launches++;throw Error('unexpected worker'); },
    findOwned:async owner=>({...owner,pid:9999,port:18171}),
    fetch:async url=>{calls++;return Response.json(url.endsWith('/room')?[]:{});},
    stopProcess:async()=>{stops++;return true;},
  }});
  assert(await recorder.start(),recorder.error);
  assert(calls>0);
  assert.equal(launches,0);
  assert.equal(recorder.ownedEndpoint.pid,9999);
  await recorder.stopForExit([]);
  assert.equal(stops,1);
});

test('an old writer disappearing during adoption cannot relaunch a stale executable',async t=>{
  const {root,create}=await workspace(t);
  const executable=path.join(root,'preserved-legacy-application');
  await fs.writeFile(executable,'never executed');
  let probes=0,launches=0;
  const platform=create({executable,lifecycle:{
    findOwned:async identity=>++probes===1 ? {...identity,pid:98765,port:18171} : null,
    isAlive:()=>false,
    fetch:async()=>{throw Object.assign(Error('gone'),{code:'ECONNREFUSED'});},
    spawn:(exe,args,options)=>{
      launches++;
      assert.equal(exe,process.execPath);
      return spawn(exe,args,options);
    },
  }});
  await assert.rejects(platform.connectCore(),{code:'RECORDER_OWNERSHIP_UNCERTAIN'});
  assert.equal(launches,0);
  await platform.connectCore();
  assert.equal(launches,1);
  assert.equal(platform.ownedEndpoint.engine,'caibo');
  await platform.capture.stop();
});

test('a held lease with no valid receipt blocks either engine, regardless of a recycled PID',async t=>{
  const {root,create}=await workspace(t);
  let launches=0;
  const lock=captureLease(root,true);
  try {
    for (const bilibiliEngine of ['legacy','caibo']) {
      const rec=create({executable:path.join(root,'missing'),bilibiliEngine,lifecycle:{spawn:()=>{launches++;}}});
      assert.equal(await rec.start(),false);
      assert.match(rec.error,/唯一确认/);
      rec.close();
      await fs.writeFile(receipt(root),JSON.stringify({engine:'caibo',pid:process.pid,port:29991,root,entry:'foreign'}));
    }
    assert.equal(launches,0);
  } finally { lock.close(); }
  assert.equal(activeCapture(root),null);
});

async function fixture(t) {
  const data=execFileSync(process.env.FFMPEG_PATH || 'ffmpeg',['-loglevel','error','-f','lavfi','-i','testsrc2=size=160x90:rate=20',
    '-f','lavfi','-i','sine=sample_rate=48000','-threads','1','-t','1','-c:v','libx264','-bf','0','-g','10','-c:a','aac','-f','flv','pipe:1']);
  const parts=tags(data.subarray(13),Infinity,false).items;
  const prefix=Buffer.concat([data.subarray(0,13),...parts.filter(p=>p[0]!==18 && p[12]===0)]);
  const media=parts.filter(p=>p[0]!==18 && p[12]===1);
  const fake={inputs:0,connections:0,headers:[],active:0};
  const server=createServer((req,res)=>{
    const {pathname}=new URL(req.url,'http://127.0.0.1');
    const send=content=>res.end(JSON.stringify({code:0,data:content}));
    if (pathname.endsWith('/nav')) return send({wbi_img:{img_url:'/'+ 'a'.repeat(32)+'.png',sub_url:'/'+'b'.repeat(32)+'.png'}});
    if (pathname.endsWith('/getInfoByRoom')) return send({room_info:{
      room_id:555,short_id:55,uid:123,live_status:1,live_start_time:1700000000,title:'test'},anchor_info:{base_info:{uname:'fixture'}}});
    if (pathname.endsWith('/getDanmuInfo')) { fake.connections++; return res.end('{"code":-1}'); }
    if (pathname.endsWith('/getRoomPlayInfo')) return send({live_status:1,playurl_info:{playurl:{stream:[
      {protocol_name:'http_stream',format:[{format_name:'flv',codec:[{codec_name:'avc',current_qn:10000,
        base_url:'/video.flv',url_info:[{host:'https://mock.bilivideo.com',extra:''}]}]}]},
    ]}}});
    if (pathname==='/video.flv') {
      fake.inputs++;
      fake.active++;
      fake.headers.push(req.headers.cookie);
      res.write(prefix);
      let period=0;
      const sendPart=()=>{
        const base=Math.floor(period/10)*1022;
        const n=period%10;
        const frames=media.filter(p=>Math.min(9,Math.floor(timestamp(p)/100))===n);
        res.write(Buffer.concat(frames.map(p=>retime(p,base+timestamp(p)))));
        period++;
      };
      const timer=setInterval(sendPart,100);
      res.on('close',()=>{fake.active--;clearInterval(timer);});
      sendPart();
      return;
    }
    res.writeHead(404).end();
  });
  fake.port=await listenLocal(server);
  t.after(()=>{server.closeAllConnections();server.close();});
  return fake;
}

test('real recording survives workbench reload, token refresh and handover without duplicate streams or capture triggers', {timeout:40000},async t=>{
  const fake=await fixture(t);
  const {store,create,root}=await workspace(t);
  const ingestor=new Ingestor(store);
  ingestor.start();
  t.after(()=>ingestor.stop());
  const children=[],triggers=[];
  let cookie='SESSDATA=fake';
  const options={credentials:{get:()=>cookie},lifecycle:{spawn:loopbackCapture(fake.port,child=>children.push(child))}};
  const first=create(options);
  first.observeRecordings((session,key)=>triggers.push([session.id,key]));
  assert(await first.start(),first.error);
  await first.addRoom({url:'55'});
  await wait(()=>store.get('SELECT live_opened FROM sources')?.live_opened===1);
  const source=store.get('SELECT * FROM sources');
  await first.poll();
  assert.equal(await first.stopIdle(),false);
  const initial=first.roomSnapshots[0].recordingProgress;
  await wait(()=>first.roomSnapshots[0].recordingProgress?.bytes>initial.bytes);
  assert.equal(first.roomSnapshots[0].recordingProgress.outputOnly,undefined);
  const before=(await fs.stat(source.path)).size;
  first.close();
  await wait(async()=>(await fs.stat(source.path)).size>before);
  const second=create(options);
  second.observeRecordings((session,key)=>triggers.push([session.id,key]));
  assert(await second.start(),second.error);
  assert.equal(activeCapture(root).pid,children[0].pid);
  assert.equal(second.roomSnapshots[0].roomId,555);
  cookie='SESSDATA=replacement';
  await second.applySavedCredentials();
  await second.poll();
  await wait(()=>fake.connections>=2);
  assert.equal(children.length,1);
  assert.equal(fake.inputs,1);
  assert.deepEqual(fake.headers,[undefined]);
  assert.deepEqual(triggers,[[source.session,'bilibili:555']]);
  assert.equal(store.get('SELECT count(*) n FROM sources').n,1);
  await second.stopRoom(555);
  await wait(()=>!fake.active && store.get('SELECT closed FROM sources').closed===2);
  assert.equal(store.get('SELECT error FROM sources').error,'');
  const xml=await fs.readFile(source.xml,'utf8');
  assert.match(xml,/<cbclock/);
  assert.match(xml,/<\/i>\s*$/);
  await second.removeRoom(555,true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root,'originals','config.json'),'utf8')).rooms,[]);
  await second.stopForExit([]);
  assert.equal(activeCapture(root),null);
  ingestor.stop();
});

test('unexpected child exit restores a permitted saved room by identity and keeps the original session', {timeout:40000}, async t=>{
  const fake=await fixture(t);
  const {root,store,create}=await workspace(t);
  const file=path.join(root,'bilibili-recording-policy.json');
  await fs.writeFile(file,'["999"]');
  store.setting('bilibili-rooms',[{roomId:555,shortId:55,name:'fixture',enabled:true,autoRecord:true}]);
  const children=[];
  const policy={coreFile:file,hasRules:()=>true,blocked:(_platform,uid)=>uid==='999',
    assertAllowed:(_platform,uid)=>assert.equal(String(uid),'123'),switching:false};
  const platform=create({policy,lifecycle:{retryMs:5,spawn:loopbackCapture(fake.port,child=>children.push(child))}});
  assert(await platform.start(),platform.error);
  await wait(()=>store.get('SELECT * FROM sources')?.live_opened);
  const first=store.get('SELECT * FROM sources');
  assert.equal(fake.inputs,1);
  const worker=children[0];
  assert.equal(worker.pid,platform.ownedEndpoint.pid);
  worker.kill('SIGKILL');
  await wait(()=>!fake.active && !activeCapture(root));
  await platform.poll();
  assert(!platform.online);
  await delay(50);
  assert(await platform.start(),platform.error);
  await wait(()=>store.get('SELECT COUNT(*) n FROM sources').n===2);
  await platform.poll();
  await platform.reconcile({full:true});
  assert.equal(children.length,2);
  assert.equal(fake.active,1);
  assert.equal(store.get('SELECT COUNT(*) n FROM sessions').n,1);
  assert.equal(store.get('SELECT COUNT(*) n FROM sources WHERE session=? AND closed=0',first.session).n,1);
  assert.equal(store.get('SELECT closed FROM sources WHERE id=?',first.id).closed,1);
  assert.ok((await fs.stat(first.path)).size>13);
  await platform.stopForExit(await platform.roomsForExit());
  assert.equal(activeCapture(root),null);
});

test('desktop service selects the independent engine with no legacy component installed', {timeout:40000}, async t=>{
  const {createApp} = await import('./helpers/authenticated-app.js');
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'capture-service-'));
  const saved={CAIBO_BILIBILI_ENGINE:'legacy',RECORDER_PATH:path.join(root,'missing'),RECORDER_PORT:'17861'};
  for (const [key,value] of Object.entries(saved)) {
    const prior=process.env[key]; process.env[key]=value;
    t.after(()=>{if (prior===undefined) delete process.env[key];else process.env[key]=prior;});
  }
  const app=await createApp({data:root,port:0,recorderPort:0,compact:false,preparation:false,updatesAutoCheck:false,
    projectRoot:root,
    recordingPolicyOptions:{fetcher:async()=>new Response('',{status:503})}});
  t.after(async()=>{
    try { if (app.recorder.bilibili.online) await app.recorder.stopForExit([]); }
    finally { await app.close(); }
    assert.equal(activeCapture(root),null);
    await fs.rm(root,{recursive:true,force:true,maxRetries:3});
  });
  await wait(()=>app.recorder.bilibili.online,25000);
  assert.equal(app.recorder.bilibili.ownedEndpoint.engine,'caibo');
  assert.equal(app.recorder.douyin.online,true);
  assert.equal(app.recorder.xiaohongshu.online,true);
  assert.equal(await app.recorder.stopIdle(),true);
  assert.equal(activeCapture(root),null);
});

test('compatible desktop reopens an independent recording and the new editor reattaches the running compatibility core', {
  skip:process.env.CAIBO_CORE_SMOKE!=='1', timeout:95000,
},async t=>{
  const fake=await fixture(t);
  const {pathToFileURL}=await import('node:url');
  const {findOwnedCore,stopOwnedCore}=await import('../server/local-endpoint.js');
  const previous=process.env.CAIBO_PREVIOUS_EDITOR ?
    pathToFileURL(path.resolve(process.env.CAIBO_PREVIOUS_EDITOR)+path.sep) : new URL('../',import.meta.url);
  const {Store:OldStore}=await import(new URL('server/store.js',previous));
  const {Recorder:Compatible}=await import(new URL('server/recorder.js',previous));
  const {Ingestor:OldIngestor}=await import(new URL('server/ingest.js',previous));
  const executable=process.env.CAIBO_PREVIOUS_RECORDER || process.env.RECORDER_PATH;
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'capture-rollback-'));
  const directory=path.join(root,'originals');
  let core,store,ingestor;
  async function disconnect(quit=true) {
    if (quit && core?.online) await core.stopForExit(await core.roomsForExit());
    core?.close();
    while (core?.pollBusy) await delay(15);
    ingestor?.stop();
    store?.close();
    store=core=ingestor=null;
  }
  t.after(async()=>{
    await disconnect();
    const found=await findOwnedCore({executable,directory});
    if (found) await stopOwnedCore(found);
    if (!activeCapture(root) && !await findOwnedCore({executable,directory}))
      await fs.rm(root,{recursive:true,force:true,maxRetries:3});
  });
  store=new Store(root);
  core=new BilibiliPlatform(store,{port:0,bilibiliEngine:'caibo',executable,lifecycle:{spawn:loopbackCapture(fake.port)}});
  assert(await core.start(),core.error);
  await core.addRoom({url:'55'});
  await wait(()=>store.get('SELECT live_opened FROM sources')?.live_opened);
  await wait(async()=> (await fs.stat(store.get('SELECT path FROM sources').path)).size>40000);
  await core.stopRoom(555);
  await core.removeRoom(555,true);
  const original=store.get('SELECT * FROM sources');
  const content=await fs.readFile(original.path);
  const xml=await fs.readFile(original.xml);
  await disconnect();
  assert.equal(activeCapture(root),null);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory,'config.json'))).rooms,[]);

  store=new OldStore(root);
  core=new Compatible(store,{port:0,executable});
  assert(await core.start(),core.error);
  assert.deepEqual(await core.api('room'),[]);
  const pid=core.ownedEndpoint.pid;
  ingestor=new OldIngestor(store);
  for(let i=0;i<12;i++) await ingestor.tick();
  const read=store.sources(original.session)[0];
  assert.equal(read.id,original.id);
  assert.equal(read.closed,2);
  assert.equal(read.error,'');
  assert(read.duration>0);
  assert(ingestor.xmlStates.get(read.id)?.complete);
  await disconnect(false);

  store=new Store(root);
  core=new BilibiliPlatform(store,{port:0,bilibiliEngine:'caibo',executable});
  assert(await core.start(),core.error);
  assert.equal(core.ownedEndpoint.pid,pid);
  assert(!core.capture);
  assert.equal(activeCapture(root),null);
  await disconnect();
  assert.deepEqual(await fs.readFile(original.path),content);
  assert.deepEqual(await fs.readFile(original.xml),xml);
  assert.equal(await findOwnedCore({executable,directory}),null);
});

test('a confirmed quit can reconnect to its own writer after losing control without spawning another', {timeout:30000}, async t=>{
  const {root,create}=await workspace(t);
  let spawns=0;
  const app=create({lifecycle:{spawn(...args){spawns++;return spawn(...args);}}});
  assert(await app.start(),app.error);
  const pid=activeCapture(root).pid;
  app.capture.close();
  assert.equal(activeCapture(root).pid,pid);
  await app.stopForExit([]);
  assert.equal(spawns,1);
  assert.equal(activeCapture(root),null);
  assert.equal(app.online,false);
});
