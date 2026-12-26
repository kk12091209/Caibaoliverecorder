import {customRow,customMessageId} from '../shared/custom-messages.js';
import {giftDisplayFields,giftMessages} from './gifts.js';
import {lotteryMessages} from './lottery-records.js';
import {compareFeed,cursorFor,validateCursor} from './feed-cursor.js';
import {messageTime} from '../shared/message-navigation.js';

// The draft can include changes that have not reached the saved edit yet.
// Drive both primary-key lookups from the short ID list, never from the whole session.
export function excludedMessages(store,session,ids,includeGiftId=false) {
  if(!Array.isArray(ids)||!ids.length||ids.length>100||
     ids.some(id=>typeof id!=='string'||!id.trim()||id.length>100||/[\u0000-\u001f\u007f]/u.test(id))){
    throw new Error('已排除记录的查询参数无效。');
  }
  const unique=[...new Set(ids)],keys=JSON.stringify(unique);
  const chat=store.all(`SELECT d.id,d.type,d.time,d.user,d.text
    FROM json_each(?) k CROSS JOIN danmaku d ON d.id=k.value
    WHERE d.session=? AND d.type='d'`,keys,session);
  const gifts=store.all(`SELECT g.id,g.type,g.time,g.user,g.platform,g.name,g.gift_id AS giftId,g.count,g.total_price AS totalPrice,g.currency,g.comment,g.icon
    FROM json_each(?) k CROSS JOIN gift_events g ON g.id=k.value
    WHERE g.session=? AND g.type IN ('gift','guard','sc')`,keys,session);
  const byId=new Map(chat.map(row=>[row.id,row]));
  if(unique.some(customMessageId)){
    const requested=new Set(unique);
    for(const item of store.edit(session).customMessages||[])if(requested.has(item.id))byId.set(item.id,customRow(item));
  }
  for(const {comment,icon,giftId,...gift} of gifts){
    byId.set(gift.id,{...gift,...(includeGiftId?{giftId}:{}),...giftDisplayFields({...gift,giftId},comment,icon,store)});
  }
  return unique.map(id=>byId.get(id)).filter(Boolean);
}

export function messageFeed(store,id,{search='',searchKind='all',sender=null,gifts=false,onlyGifts=false,style,from=0,to,at,cursor,direction='after',limit=300}={}) {
  const duration=messageTime(store.session(id)?.duration,store.session(id)?.duration);
  to??=duration;
  if(!Number.isFinite(from)||!Number.isFinite(to)||from<0||to<from||at!==undefined&&(!Number.isFinite(at)||at<0))throw new Error('弹幕列表时间范围无效。');
  search=search.trim();
  if(search){
    from=0;
    to=duration;
    if(!['all','chat','gifts'].includes(searchKind))throw new Error('搜索记录类型无效。');
    gifts=searchKind!=='chat';
    onlyGifts=searchKind==='gifts';
    sender=null;
    style=undefined;
  }
  from=messageTime(from,duration);to=messageTime(to,duration);
  if(at!==undefined)at=Math.max(from,Math.min(to,at));
  if(!['before','after'].includes(direction))throw new Error('列表翻页方向无效。');
  if(cursor)cursor=validateCursor(cursor);
  if(cursor&&(cursor.time<from||cursor.time>to))throw new Error('列表分页位置超出已录制范围。');
  limit=Math.min(300,Math.max(1,limit));
  const read=(page,count)=>{
    const options={from,to,search,style,limit:count,page};
    const rows=[...(!onlyGifts?store.messages(id,from,to,search,count,undefined,undefined,sender,page):[]),
      ...(gifts&&!sender?[...giftMessages(store,id,{...options,includeSuperChat:true}),...lotteryMessages(store,id,options)]:[])];
    rows.sort(compareFeed);
    return page.direction==='before'?rows.slice(-count):rows.slice(0,count);
  };
  let rows,hasBefore=false,hasAfter=false;
  if(!cursor&&Number.isFinite(at)&&at>0){
    const pivot={time:at,key:''},previous=read({direction:'before',cursor:pivot},Math.floor(limit*.75)+1),next=read({direction:'after',cursor:pivot},Math.ceil(limit*.25)+1);
    hasBefore=previous.length>Math.floor(limit*.75);hasAfter=next.length>Math.ceil(limit*.25);
    rows=[...previous.slice(-Math.floor(limit*.75)),...next.slice(0,Math.ceil(limit*.25))];
  }else{
    const found=read({direction,cursor},limit+1),more=found.length>limit;
    rows=direction==='before'?found.slice(-limit):found.slice(0,limit);
    hasBefore=direction==='before'?more:!!cursor;
    hasAfter=direction==='after'?more:!!cursor;
  }
  return {rows,before:cursorFor(rows[0]),after:cursorFor(rows.at(-1)),hasBefore,hasAfter,from,to};
}
