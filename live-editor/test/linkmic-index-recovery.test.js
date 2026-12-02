import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../server/store.js';
import {LinkmicIndex, LINKMIC_INDEX_VERSION} from '../server/linkmic.js';
import {FLV_HEADER} from '../server/ingest.js';
import {linkmicEventAt} from '../shared/linkmic-labels.js';
import {seiTag} from './helpers/linkmic-sei.js';

const roomId='1234',linkId='24_mic';
const voice=talk=>({app_data:{ver:3,ui_layout:27,interactive_scene:5,sub_scene:5,channel_id:roomId,
  canvas:{width:360,height:640},grids:[{p:0,uid_str:linkId,type:2,w:0,h:0,talk}] }});
const caption=(text,sequence)=>({audio_subtitle:{subtitles:[{user_id:linkId,text,sequence,definite:false}]}});

function packet(value,dts,pts=dts){
  const tag=seiTag(value,100,dts/1000);
  tag.writeIntBE(pts-dts,13,3);
  return tag;
}

async function fixture(t,{closed=2}={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-linkmic-index-'));
  const store=new Store(path.join(root,'data'));
  const session=store.createSession();
  const file=path.join(root,'original.flv'),source=store.addSource(session.id,file);
  store.run('UPDATE sources SET closed=?,duration=10 WHERE id=?',closed,source.id);
  store.setting('douyin-session:'+session.id,{platform:'douyin',roomId});
  let index=new LinkmicIndex(store);
  t.after(async()=>{await index.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  return {store,session,file,root,source,sourceRow:()=>store.sources(session.id)[0],
    rebuild:async()=>{await index.close();index=new LinkmicIndex(store);},
    scan:()=>index.ensure(session.id),step:()=>index.scan(store.sources(session.id)[0]),
    index:()=>index,row:key=>store.setting('linkmic-index:'+source.id)?.[key]};
}

test('video display order is restored across live reads and restarts, including same-PTS observations and captions',async t=>{
  const f=await fixture(t,{closed:0});
  await fs.writeFile(f.file,Buffer.concat([FLV_HEADER,packet(voice(0),1000),packet(voice(1),2000,2300)]));
  await f.scan();
  const speaker=time=>linkmicEventAt(f.index().events(f.session.id),time)?.participants[0]?.speaking;
  assert.equal(speaker(2.3),true,'the provisional latest frame is visible during recording');
  await f.rebuild();
  await fs.appendFile(f.file,Buffer.concat([
    packet(voice(0),2100),packet(caption('earlier',1),2140,2170),
    packet(caption('corrected',2),2200,2300),packet(voice(0),2250,2300),packet(voice(1),2330,2400)
  ]));
  await f.scan();
  assert.equal(speaker(2.29),false);
  assert.equal(speaker(2.3),false,'last observation at the same presentation time wins');
  assert.equal(speaker(2.4),true);
  const at=time=>linkmicEventAt(f.index().events(f.session.id,time-.01,time+.02),time)?.radioSubtitle?.text;
  assert.equal(at(2.18),'earlier');
  assert.equal(at(2.3),'corrected');
  f.store.run('UPDATE sources SET closed=2 WHERE id=?',f.source.id);
  await f.scan();
  assert.equal(f.row('complete'),true);
  assert.equal(speaker(2.41),true);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM linkmic_frames WHERE end<=time').n,0);
});

test('a disconnected original with a v14 empty completion is indexed after reconnect; a true empty source completes',async t=>{
  const f=await fixture(t);
  f.store.setting('linkmic-index:'+f.source.id,{version:14,mode:'chunks',seq:0,complete:true});
  await f.scan();
  assert.equal(f.row('version'),14,'absence is not a successful upgrade');
  await fs.writeFile(f.file,FLV_HEADER);
  await f.scan();
  assert.equal(f.row('version'),14,'a header alone cannot account for an existing recording');
  await fs.writeFile(f.file,Buffer.concat([FLV_HEADER,packet(voice(1),1150)]));
  await f.scan();
  assert.equal(f.row('version'),LINKMIC_INDEX_VERSION);
  assert.equal(f.index().events(f.session.id)[0].participants[0].speaking,true);
  const empty=path.join(f.root,'empty.flv');
  await fs.writeFile(empty,Buffer.concat([FLV_HEADER,packet({other:'valid FLV, no linkmic'},3500)]));
  const second=f.store.addSource(f.session.id,empty);
  f.store.run('UPDATE sources SET closed=2,duration=10 WHERE id=?',second.id);
  await f.scan();
  assert.equal(f.store.setting('linkmic-index:'+second.id).complete,true);
  assert.deepEqual(f.store.all('SELECT * FROM linkmic_frames WHERE source=?',second.id),[]);
});

test('presentation timestamps beyond the live reordering window are repaired exactly once the source seals',async t=>{
  const f=await fixture(t,{closed:0});
  await fs.writeFile(f.file,Buffer.concat([FLV_HEADER,packet(voice(0),1000),packet(voice(1),2000),packet(voice(0),4000)]));
  await f.scan();
  await fs.appendFile(f.file,packet(voice(1),4200,1500));
  await f.scan();
  assert.equal(f.row('rebuild'),true);
  f.store.run('UPDATE sources SET closed=2 WHERE id=?',f.source.id);
  await f.rebuild();
  await f.scan();
  assert.equal(f.row('complete'),true);
  assert.equal(f.row('rebuild'),undefined);
  const entries=f.index().events(f.session.id).map(entry=>[entry.time,entry.participants[0]?.speaking]);
  assert.deepEqual(entries,[[1,false],[1.5,true],[4,false]]);
});

test('a sealed original with a truncated tag uses complete registered chunks',async t=>{
  const f=await fixture(t);
  f.store.setting('linkmic-index:'+f.source.id,{version:14,complete:true});
  const good=packet(voice(1),1200),fragment=path.join(f.root,'original.flvpart');
  await fs.writeFile(f.file,Buffer.concat([FLV_HEADER,good,packet(voice(0),1500).subarray(0,60)]));
  await fs.writeFile(fragment,good);
  f.store.run('INSERT INTO chunks VALUES(?,?,?,?,?,?)',f.source.id,0,1.2,1.2,fragment,good.length);
  await f.scan();
  assert.equal(f.row('complete'),true);
  assert.equal(f.row('mode'),'chunks');
  assert.equal(f.index().events(f.session.id)[0].participants[0].speaking,true);
});

test('if both versions of the media are incomplete the old index remains until the original is usable again',async t=>{
  const f=await fixture(t);
  const old=JSON.stringify({participants:[]}),good=packet(voice(1),1200),fragment=path.join(f.root,'first.flvpart');
  const partial=packet(voice(0),1500).subarray(0,60);
  const damaged=path.join(f.root,'later.flvpart');
  f.store.run('INSERT INTO linkmic_frames VALUES(?,?,?,?)',f.source.id,1,3,old);
  f.store.setting('linkmic-index:'+f.source.id,{version:14,complete:true});
  await fs.writeFile(f.file,Buffer.concat([FLV_HEADER,good,partial]));
  await fs.writeFile(fragment,good);
  await fs.writeFile(damaged,partial);
  f.store.run('INSERT INTO chunks VALUES(?,?,?,?,?,?)',f.source.id,0,1.2,1.2,fragment,good.length);
  f.store.run('INSERT INTO chunks VALUES(?,?,?,?,?,?)',f.source.id,1,1.5,1.5,damaged,partial.length);
  await f.scan();
  assert.equal(f.row('staging'),true);
  assert.equal(f.row('seq'),1,'the indexer stops rather than switching repeatedly between invalid sources');
  assert.equal(f.store.get('SELECT data FROM linkmic_frames WHERE source=?',f.source.id).data,old);
  await fs.writeFile(f.file,Buffer.concat([FLV_HEADER,good,packet(voice(0),1500)]));
  await f.rebuild();
  await f.scan();
  assert.equal(f.row('complete'),true);
  assert.equal(f.row('mode'),'original');
  const entries=f.index().events(f.session.id).map(entry=>[entry.time,entry.participants[0].speaking]);
  assert.deepEqual(entries,[[1.2,true],[1.5,false]]);
});

test('an interrupted archival upgrade keeps all old tracks until verified replacement from ordered chunks',async t=>{
  const f=await fixture(t);
  const old=JSON.stringify({participants:[]});
  const tables=['linkmic_frames','camera_frames','radio_subtitles'];
  for(const table of tables)f.store.run(`INSERT INTO ${table} VALUES(?,?,?,?)`,f.source.id,1,3,old);
  f.store.setting('linkmic-index:'+f.source.id,{version:14,complete:true});
  const first=path.join(f.root,'first.flvpart'),last=path.join(f.root,'last.flvpart');
  const firstBytes=Buffer.concat([packet(voice(0),1000),packet(voice(1),2000,2300)]);
  const lastBytes=Buffer.concat([packet(voice(1),2150,2100),packet(voice(0),2200,2210)]);
  await fs.writeFile(first,firstBytes);
  f.store.run('INSERT INTO chunks VALUES(?,?,?,?,?,?)',f.source.id,0,1,2.2,first,firstBytes.length);
  f.store.run('INSERT INTO chunks VALUES(?,?,?,?,?,?)',f.source.id,1,2.2,4,last,lastBytes.length);
  await f.scan();
  assert.equal(f.row('staging'),true);
  for(const table of tables)assert.equal(f.store.get(`SELECT data FROM ${table} WHERE source=?`,f.source.id)?.data,old);
  await f.rebuild();
  await fs.writeFile(last,lastBytes);
  const run=f.store.run.bind(f.store);
  f.store.run=(sql,...args)=>{
    if(sql.startsWith('INSERT INTO radio_subtitles(source,time,end,data)'))throw new Error('cannot commit replacement');
    return run(sql,...args);
  };
  await assert.rejects(f.scan(),/cannot commit replacement/);
  for(const table of tables)assert.equal(f.store.get(`SELECT data FROM ${table} WHERE source=?`,f.source.id)?.data,old);
  f.store.run=run;
  await f.rebuild();
  await f.scan();
  assert.equal(f.row('complete'),true);
  const entries=f.index().events(f.session.id).map(entry=>[entry.time,entry.participants[0]?.speaking]);
  assert.deepEqual(entries,[[1,false],[2.1,true],[2.21,false],[2.3,true]]);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM linkmic_observations').n,0);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM linkmic_intervals_pending').n,0);
  for(const table of tables.slice(1))assert.deepEqual(f.store.all(`SELECT * FROM ${table} WHERE source=?`,f.source.id),[]);
});
