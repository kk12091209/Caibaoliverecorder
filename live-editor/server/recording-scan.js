import fs from 'node:fs/promises';
import path from 'node:path';
import {setImmediate as yieldTurn} from 'node:timers/promises';

const platformDirectories=new Set(['douyin','xiaohongshu']);
const batchSize=256;

async function metadata(file){
  let xml;
  try{
    const handle=await fs.open(file.path.replace(/\.flv$/i,'.xml'),'r');
    try{
      const buffer=Buffer.alloc(16384);
      const {bytesRead}=await handle.read(buffer,0,buffer.length,0);
      xml=buffer.subarray(0,bytesRead).toString('utf8');
    }finally{await handle.close();}
  }catch{return null;}
  const info=xml.match(/<BililiveRecorderRecordInfo\s+([^>]+)/)?.[1]||'';
  const attrs=Object.fromEntries(Array.from(info.matchAll(/(\w+)="([^"]*)"/g),m=>[m[1],m[2]]));
  const room=Number(attrs.roomid);
  if(!Number.isSafeInteger(room)||room<=0)return null;
  const wall=Number.isFinite(Date.parse(attrs.start_time))?attrs.start_time:file.birthtime.toISOString();
  const title=(attrs.title||`直播间 ${room}`).replace(/&quot;/g,'"').replace(/&amp;/g,'&');
  return {room,wall,title};
}

// A completed receipt is evidence of the size at close. Never infer ownership
// from today's path, or silently rebuild a user's clips against changed media.
function checkHistoricalIndexes(recorder){
  const {store}=recorder;
  if(recorder.checkedIndexes||!store.diagnostics)return;
  const rows=store.all(`SELECT s.id,s.pos,r.room,json_extract(f.fingerprint,'$.size') AS bytes
    FROM sources s JOIN sessions r ON r.id=s.session
    JOIN source_file_receipts f ON f.source=s.id AND f.path=s.path
    WHERE s.closed=2 AND s.error='' AND r.room>0 AND r.deleted_at=''
    AND CASE WHEN json_valid(f.fingerprint) THEN CAST(json_extract(f.fingerprint,'$.size') AS INTEGER)>s.pos ELSE 0 END
    LIMIT 10`);
  for(const row of rows)store.diagnostics.record('B站历史索引',
    `房间 ${row.room} 的素材 ${row.id} 索引只读到 ${row.pos} 字节，原片关闭时记录为 ${row.bytes} 字节。请核对片尾，保留原片和剪辑记录。`,{level:'警告'});
  recorder.checkedIndexes=true;
}

// A scan can overlap a webhook or a change of recording task. Only sources already
// open in this snapshot can be sealed, and absence from a listing proves nothing.
export async function scanRecordings(recorder,{full=true,openings=new Map(recorder.openings)}={}){
  const {store,directory}=recorder;
  const stopped=()=>recorder.closed||recorder.quitting;
  if(stopped())return;
  const rooms=new Map(recorder.rooms.map(r=>[Number(r.roomId),{recording:r.recording,task:r.recordingTaskId}]));
  const open=store.all(`SELECT s.id,s.session,s.wall,s.path,r.room FROM sources s
    JOIN sessions r ON r.id=s.session WHERE s.closed=0 AND r.room>0 AND r.deleted_at=''`);
  const openSessions=new Set(open.map(s=>s.session));
  // Missing the first webhook for a live room must still discover its directory.
  if(!full&&Array.from(rooms).some(([id,r])=>r.recording&&!open.some(s=>s.room===id)))full=true;
  const active=new Set();
  if(!full){
    for(const source of open){
      let dir=path.dirname(source.path);
      while(dir!==directory&&dir.startsWith(directory+path.sep)){
        active.add(dir);
        dir=path.dirname(dir);
      }
    }
    if(!open.length)return;
  }
  const seen=new Set(),newest=new Map(),unknown=[];
  const observe=source=>{
    const time=Date.parse(source.wall);
    if(Number.isFinite(time)&&time>(newest.get(source.session)??-Infinity))newest.set(source.session,time);
  };
  async function inspect(files){
    // One indexed lookup per batch. Do not stat or open XML for registered files.
    const known=store.all('SELECT id,path,session,wall,closed FROM sources WHERE path IN (SELECT value FROM json_each(?))',JSON.stringify(files));
    const paths=new Set();
    for(const source of known){
      paths.add(source.path);
      if(!source.closed)seen.add(source.id);
      if(openSessions.has(source.session))observe(source);
    }
    for(const file of files){
      if(stopped())return;
      if(paths.has(file)||store.wasSourceDeleted(file))continue;
      try{
        const stat=await fs.stat(file);
        if(stat.isFile())unknown.push({path:file,birthtime:stat.birthtime});
      }catch(error){if(error.code!=='ENOENT')throw error;}
    }
  }
  async function walk(dir){
    let entries;
    try{entries=await fs.readdir(dir,{withFileTypes:true});}
    catch(error){if(error.code==='ENOENT'&&dir!==directory)return;throw error;}
    let files=[];
    for(const entry of entries){
      if(stopped())return;
      const file=path.join(dir,entry.name);
      if(entry.isDirectory()){
        if(dir===directory&&platformDirectories.has(entry.name.toLowerCase()))continue;
        if(full||active.has(file))await walk(file);
      }else if(entry.isFile()&&/\.flv$/i.test(entry.name)){
        files.push(file);
        if(files.length===batchSize){await inspect(files);files=[];await yieldTurn();}
      }
    }
    if(files.length&&!stopped())await inspect(files);
  }
  await walk(directory);
  unknown.sort((a,b)=>a.birthtime-b.birthtime);
  for(const file of unknown){
    if(stopped())return;
    const info=await metadata(file);
    if(stopped())return;
    // FileOpening or deletion may have won the race while reading the XML.
    if(!info||store.wasSourceDeleted(file.path)||store.get('SELECT id FROM sources WHERE path=?',file.path))continue;
    const {room,wall,title}=info;
    const session=store.get("SELECT * FROM sessions WHERE room=? AND deleted_at='' AND status IN ('recording','waiting') ORDER BY created DESC LIMIT 1",room)
      ||store.createSession({room,title,created:wall});
    observe(store.addSource(session.id,file.path,Math.max(0,(Date.parse(wall)-Date.parse(session.created))/1000),wall,false));
  }
  if(stopped())return;
  for(const source of open){
    if(!seen.has(source.id)||openings.get(source.room)!==recorder.openings.get(source.room))continue;
    const sample=rooms.get(source.room),current=recorder.rooms.find(r=>Number(r.roomId)===source.room);
    if(!sample||!current||sample.task!==current.recordingTaskId||sample.recording!==current.recording)continue;
    if(sample.recording===false||newest.get(source.session)>Date.parse(source.wall))
      store.run('UPDATE sources SET closed=1 WHERE id=? AND closed=0',source.id);
  }
  if(full){
    checkHistoricalIndexes(recorder);
    recorder.lastFullScan=Date.now();
  }
}
