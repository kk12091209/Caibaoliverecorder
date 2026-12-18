import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createApp,fetch} from './helpers/authenticated-app.js';
import {WorkbenchEvents} from '../server/workbench-events.js';

function fill(store, following) {
  store.transaction(() => {
    for (let i=0; i<1000; i++) store.createSession({
      id:'session-'+i, room:10, title:'隔离素材 '+i, created:new Date(i*60000).toISOString(), status:'finished',
    });
    for (let i=0; i<64; i++) {
      const uid=String(1000+i);
      following.register({uid,name:'隔离主播 '+i,profile:''});
      for (let j=0; j<10; j++) {
        const id=uid+'-'+j;
        store.run(`INSERT INTO douyin_follow_intervals(id,uid,name,web_rid,room_id,host,discovered,ended)
          VALUES(?,?,?,?,?,?,?,?)`,id,uid,'主播','10','10','房主',j,j+1);
        store.run('INSERT INTO douyin_follow_materials VALUES(?,?)',id,'session-'+(i*10+j));
      }
    }
  });
}

test('64 anchors and 1000 materials use demand-loaded history, shared list queries and zero empty-poll writes', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-workbench-load-'));
  const app=await createApp({data:root,port:0,noRecorder:true,ffmpeg:'unused',ffprobe:'unused',preparation:false,compact:false,updatesAutoCheck:false});
  app.ingestor.stop();
  t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});});
  await app.startupRecovery;
  const {store,recorder}=app;
  fill(store,recorder.douyin.following);
  const queries=[], all=store.all.bind(store);
  store.all=(sql,...args)=>{queries.push(sql);return all(sql,...args);};
  const read=async route=>{
    const response=await fetch(app.runtime.origin+route);
    assert.equal(response.status,200);
    return response.json();
  };
  const historyReads=()=>queries.filter(sql=>sql.includes('JOIN douyin_follow_intervals i ON i.rowid')).length;
  const projected=()=>queries.filter(sql=>sql.includes('FROM douyin_follow_materials m JOIN')).length;
  const summary=app.snapshot(true);
  assert.equal(summary.anchors.length,64);
  assert.equal(summary.sessions.length,200);
  assert.ok(summary.materialListVersion);
  assert.equal(summary.anchors.some(a=>'history' in a),false);
  assert.equal('following' in summary,false);
  assert.equal(historyReads(),0);
  assert.equal(projected(),1);
  const warm=app.snapshot(true);
  assert.deepEqual(warm.sessions,summary.sessions);
  assert.equal(projected(),1);
  const httpSummary=await read('/api/state?view=summary');
  assert.deepEqual(httpSummary.anchors,summary.anchors);
  assert.equal('following' in httpSummary,false);
  assert.equal(historyReads(),0);
  const full=await read('/api/state');
  assert.equal(full.following.length,64);
  assert.equal(full.anchors.at(-1).history.length,10);
  assert.deepEqual(full.anchors.at(-1).history,full.following.at(-1).history);
  assert.equal(historyReads(),1);
  const detail=await read('/api/follow-users/1063/history');
  assert.deepEqual(detail.history,full.following.at(-1).history);
  assert.deepEqual(detail.history[0].materials,['session-639']);
  assert.equal(historyReads(),2);
  assert.equal((await fetch(app.runtime.origin+'/api/follow-users/0/history')).status,404);
  // Preserve legacy per-session origin settings, including changes committed by a second connection.
  const backend=new DatabaseSync(path.join(root,'editor.sqlite'));
  try {
    backend.prepare('INSERT INTO settings VALUES(?,?)').run('douyin-session:session-999',JSON.stringify({platform:'douyin',hostName:'旧素材主播'}));
  } finally { backend.close(); }
  const refreshed=await read('/api/state?view=summary');
  assert.equal(refreshed.sessions[0].hostName,'旧素材主播');
  assert.equal(refreshed.sessions[0].platform,'douyin');
  const get=store.get.bind(store),run=store.run.bind(store);
  let roomReads=0,roomWrites=0;
  store.get=(sql,...args)=>{if(args[0]==='douyin-rooms'||args[0]==='xiaohongshu-rooms') roomReads++;return get(sql,...args);};
  store.run=(sql,...args)=>{if(args[0]==='douyin-rooms'||args[0]==='xiaohongshu-rooms') roomWrites++;return run(sql,...args);};
  for (const core of [recorder.douyin.core,recorder.xiaohongshu.core]) {
    core.started=true;
    for (let i=0; i<720; i++) await core.poll();
    core.started=false;
  }
  assert.deepEqual([roomReads,roomWrites],[0,0]);
  const core=recorder.douyin.core, room=core.entry({webRid:'123',name:'原名',enabled:false});
  core.entries.set(room.webRid,room);core.save();core.save();
  room.name='新名';core.save();core.save();
  assert.deepEqual([roomReads,roomWrites],[2,2]);
  assert.equal(store.setting('douyin-rooms')[0].name,'新名');
  t.diagnostic(JSON.stringify({summaryBytes:Buffer.byteLength(JSON.stringify(summary)),legacyBytes:Buffer.byteLength(JSON.stringify(full)),
    summaryFollowHistoryQueries:0,legacyHistoryQueries:1,oneUserHistoryQueries:1,emptyPolls:1440,emptySettingWrites:0,emptySettingReads:0}));
});

test('summary subscribers share each tick, receive a full baseline and catch up after backpressure', () => {
  let value={rooms:[],sessions:[1],version:'a'};
  const reads=[];
  const events=new WorkbenchEvents(summary=>{reads.push(summary);return summary ? value : {...value,following:[]};});
  const client=summary=>{
    const res=new EventEmitter();
    res.messages=[];res.writeHead=()=>{};res.write=s=>res.messages.push(JSON.parse(s.slice(6).trim()));res.end=()=>res.emit('close');
    events.subscribe(res,summary);return res;
  };
  const a=client(true), b=client(true), legacy=client(false);
  assert.deepEqual(a.messages[0],value);
  reads.length=0;events.broadcast();assert.deepEqual(reads,[true,false]);
  assert.deepEqual(a.messages.at(-1),{workbench:'heartbeat'});
  assert.deepEqual(legacy.messages.at(-1).following,[]);
  b.writableNeedDrain=true;
  value={rooms:[4],sessions:[1],version:'a'};events.broadcast();
  assert.deepEqual(a.messages.at(-1),{workbench:'patch',fields:{rooms:[4]},removed:[]});
  value={rooms:[4],sessions:[1,2]};events.broadcast();
  b.writableNeedDrain=false;events.broadcast();
  assert.deepEqual(b.messages.at(-1),{workbench:'patch',fields:{rooms:[4],sessions:[1,2]},removed:['version']});
  assert.deepEqual(client(true).messages[0],value);
  events.close();
  reads.length=0;events.broadcast();assert.deepEqual(reads,[]);
});

async function* messages(stream) {
  let pending='';
  for await (const text of stream.pipeThrough(new TextDecoderStream())) {
    pending+=text;
    let end;
    while ((end=pending.indexOf('\n\n'))>=0) {
      const event=pending.slice(0,end);
      pending=pending.slice(end+2);
      yield JSON.parse(event.slice('data: '.length));
    }
  }
}

test('real workbench SSE sends idle heartbeat, changed fields and current full state on reconnect', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-workbench-push-'));
  const app=await createApp({data:root,port:0,noRecorder:true,ffmpeg:'unused',ffprobe:'unused',preparation:false,compact:false,updatesAutoCheck:false});
  t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});});
  await app.startupRecovery;
  const endpoint=app.runtime.origin+'/api/events?view=summary';
  const client=new AbortController();
  const response=await fetch(endpoint,{signal:AbortSignal.any([client.signal,AbortSignal.timeout(15000)])});
  assert.equal(response.status,200);
  try {
    const events=messages(response.body);
    const first=(await events.next()).value;
    assert.ok(Array.isArray(first.anchors));
    assert.ok(first.materialListVersion);
    assert.equal('following' in first,false);
    let event;
    do {event=(await events.next()).value;} while(event.workbench!=='heartbeat');
    app.store.setting('window-close-action','background');
    do {event=(await events.next()).value;} while(event.fields?.closeAction!=='background');
    assert.equal(event.workbench,'patch');
    assert.equal('sessions' in event.fields,false);
  } finally {client.abort();}
  const second=new AbortController();
  const reconnect=await fetch(endpoint,{signal:AbortSignal.any([second.signal,AbortSignal.timeout(5000)])});
  try {
    const initial=(await messages(reconnect.body).next()).value;
    assert.equal(initial.closeAction,'background');
    assert.ok(Array.isArray(initial.sessions));
  } finally {second.abort();}
});

test('opt-in session deltas survive backpressure and retain legacy summary compatibility',()=>{
  let sessions=Array.from({length:200},(_,i)=>({id:String(i),title:'列表中的 } 和 , 与 emoji 😀',duration:0}));
  const events=new WorkbenchEvents(()=>({sessions}));
  const connect=partial=>{
    const r=new EventEmitter();r.writeHead=()=>{};r.end=()=>r.emit('close');
    r.write=raw=>{r.frame=JSON.parse(raw.slice(6));r.bytes=Buffer.byteLength(raw);};
    events.subscribe(r,true,partial);
    assert.deepEqual(r.frame.sessions,sessions);
    return r;
  };
  const slow=connect(true),active=connect(true),legacy=connect(false);
  const baseline=active.bytes;
  slow.writableNeedDrain=true;
  sessions[0].duration++;
  events.broadcast();
  assert.ok(active.bytes<baseline/4);
  assert.ok(!active.frame.fields.sessions);
  assert.equal(active.frame.sessionRows.runs[0][1][0].duration,1);
  assert.deepEqual(legacy.frame.fields.sessions,sessions);
  sessions[199].duration++;
  slow.writableNeedDrain=false;
  events.broadcast();
  const visible=Array.from({length:200},(_,i)=>({id:String(i),title:sessions[i].title,duration:0}));
  for (const [from,rows] of slow.frame.sessionRows.runs)visible.splice(from,rows.length,...rows);
  assert.deepEqual(visible,sessions);
  events.broadcast();assert.deepEqual(active.frame,{workbench:'heartbeat'});
  sessions=sessions.slice().reverse();events.broadcast();
  assert.deepEqual(slow.frame.fields.sessions,sessions);
  sessions.pop();events.broadcast();
  assert.deepEqual(active.frame.fields.sessions,sessions);
  connect(true);events.close();
});
