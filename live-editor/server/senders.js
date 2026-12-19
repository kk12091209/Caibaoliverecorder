import {chatEventsWithOffsets,chatMessageId,xmlAttributes} from './chat-xml.js';
import fs from 'node:fs/promises';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {giftEventId,giftSenderId} from './gifts.js';

export function installSenders(store){store.db.exec(`
 CREATE TABLE IF NOT EXISTS danmaku_senders(message TEXT PRIMARY KEY REFERENCES danmaku(id) ON DELETE CASCADE,platform TEXT NOT NULL,uid TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS dm_sender ON danmaku_senders(platform,uid,message);
 CREATE TABLE IF NOT EXISTS sender_index_sources(source TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,pos INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS gift_sender_index_sources(source TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,pos INTEGER NOT NULL);
`);store.senders=new SenderIndex(store);}

const numericSender=/^[1-9]\d{0,30}$/;
const xhsSender=/^[a-f0-9]{24}$/;

export function senderFromXml(attributes,source,store,state={},fields){
  // Cache only the session fallback. A record can still declare its own platform.
  const origin=state.senderPlatform??=(store.setting('xiaohongshu-session:'+source.session)?'xiaohongshu':
    store.setting('douyin-session:'+source.session)?'douyin':'bilibili');
  const platform=attributes.platform==='xiaohongshu'||origin==='xiaohongshu'?'xiaohongshu':
    attributes.platform==='douyin'||origin==='douyin'?'douyin':'bilibili';
  // Old Douyin XML used uid for the message ID. Never mistake it for a user ID.
  const id=platform!=='bilibili'?attributes.sender_id:(fields??(attributes.p||'').split(','))[6];
  return (platform==='xiaohongshu'?xhsSender:numericSender).test(id||'')?{platform,uid:id}:null;
}

// Only use this statement for messages inserted successfully in this
// transaction. Backfills and retries must still go through saveSender.
export function prepareSenderInsert(store) {
  return store.db.prepare('INSERT OR IGNORE INTO danmaku_senders(message,platform,uid) VALUES(?,?,?)');
}

export function saveSender(store,message,sender){
  if(sender)store.run('INSERT OR IGNORE INTO danmaku_senders SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM danmaku WHERE id=?)',message,sender.platform,sender.uid,message);
}

// A cursor describes a contiguous prefix. On older stores a missing cursor means
// byte zero, even if ingestion has already reached the middle of the file.
function advance(store,index,source,from,to){
  if(from===0){
    store.run(`INSERT INTO ${index}(source,pos) VALUES(?,?)
      ON CONFLICT(source) DO UPDATE SET pos=excluded.pos WHERE pos=0`,source,to);
  }else{
    store.run(`UPDATE ${index} SET pos=? WHERE source=? AND pos=?`,to,source,from);
  }
}

export function advanceSenderIndexes(store,source,from,to){
  advance(store,'sender_index_sources',source,from,to);
  advance(store,'gift_sender_index_sources',source,from,to);
}

const batchBytes=256*1024;
export class SenderIndex{
  constructor(store){this.store=store;this.pending=new Map();}
  prepare(session,includeGifts=false){
    const pending=this.pending.get(session);
    if(pending&&(!includeGifts||pending.includeGifts))return pending.work;
    // A UID lookup may arrive during a chat-only backfill. Finish that pass
    // first, then query the remaining gaps without racing its cursor writes.
    const run=()=>this.scan(session,includeGifts);
    const work=(pending?pending.work.then(run):run()).finally(()=>{
      if(this.pending.get(session)?.work===work)this.pending.delete(session);
    });
    this.pending.set(session,{work,includeGifts});
    return work;
  }
  async scan(session,includeGifts){
    const store=this.store;
    if(store.closed)return;
    // A UID search can repair both indexes in a single pass. Normal message
    // reads never parse gift attributes or open files solely to index gifts.
    const sources=store.all(`SELECT s.id,s.session,s.xml,s.xmlpos,COALESCE(c.pos,0) AS chatPos,
        ${includeGifts?'COALESCE(g.pos,0)':'s.xmlpos'} AS giftPos
      FROM sources s LEFT JOIN sender_index_sources c ON c.source=s.id
      ${includeGifts?'LEFT JOIN gift_sender_index_sources g ON g.source=s.id':''}
      WHERE s.session=? AND s.xmlpos>0 AND (s.xmlpos>COALESCE(c.pos,0)
        ${includeGifts?'OR s.xmlpos>COALESCE(g.pos,0)':''})`,session);
    for(const source of sources){
      if(store.closed||!store.session(session))return;
      if(!source.xml)continue;
      let file;
      try{file=await fs.open(source.xml,'r');}catch(e){if(e.code==='ENOENT')continue;throw e;}
      try{await this.scanSource(source,file);}finally{await file.close();}
    }
  }
  async scanSource(source,file){
    const store=this.store,state={};
    let pos=Math.min(source.chatPos,source.giftPos),size=batchBytes;
    while(pos<source.xmlpos&&!store.closed&&store.session(source.session)){
      const bytes=Buffer.alloc(Math.min(size,source.xmlpos-pos));
      const {bytesRead}=await file.read(bytes,0,bytes.length,pos);
      if(!bytesRead||store.closed||!store.session(source.session))break;
      const text=bytes.toString('utf8',0,bytesRead),messages=[],gifts=[];
      let next=pos;
      for(const {match,offset,end} of chatEventsWithOffsets(text,pos)){
        next=end;
        const type=match[1];
        if(type==='d'&&offset>=source.chatPos){
          const sender=senderFromXml(xmlAttributes(match[2]),source,store,state);
          if(sender)messages.push([chatMessageId(source,offset),sender]);
        }else if(offset>=source.giftPos&&(type==='sc'||type==='gift'||type==='guard')){
          const attributes=xmlAttributes(match[2]),uid=giftSenderId(attributes);
          if(uid)gifts.push([giftEventId(type,attributes,source,offset),uid]);
        }
      }
      if(next===pos){
        // Long headers or a large event may exceed a normal backfill batch.
        // Match the live ingestor's upper bound without skipping unread bytes.
        if(bytesRead<size||size>=4*1024*1024)break;
        size*=2;
        continue;
      }
      store.transaction(()=>{
        for(const [id,sender] of messages)saveSender(store,id,sender);
        for(const [id,uid] of gifts)store.run("UPDATE gift_events SET sender_uid=? WHERE id=? AND sender_uid=''",uid,id);
        if(next>source.chatPos)advance(store,'sender_index_sources',source.id,Math.max(pos,source.chatPos),next);
        if(next>source.giftPos)advance(store,'gift_sender_index_sources',source.id,Math.max(pos,source.giftPos),next);
      });
      pos=next;
      size=batchBytes;
      await yieldTurn();
    }
  }
  async close(){await Promise.allSettled([...this.pending.values()].map(task=>task.work));}
}
