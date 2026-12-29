import { validateMessageEdits } from './message-edits.js';

// Match the scrolling renderer's text limit so a saved line is never silently clipped.
export const MAX_CUSTOM_TEXT = 200;
export const customMessageId = id => typeof id === 'string' && /^custom-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);

export function validateCustomMessages(items, duration) {
  if (!Array.isArray(items) || items.length > 10000) throw new Error('自定义弹幕数量无效。');
  const ids = new Set();
  return items.map(item => {
    if (!customMessageId(item?.id) || ids.has(item.id)) throw new Error('自定义弹幕标识无效或重复。');
    const {id,time,user,text}=item;
    ids.add(id);
    if (!Number.isInteger(time) || time<0 || time>=duration) throw new Error('出现时间必须在当前录像范围内，精确到秒。');
    validateMessageEdits({[id]:{user,text}});
    if(text.length>MAX_CUSTOM_TEXT)throw new Error('弹幕内容最多 200 个字符。');
    return {id,time,user:user.trim(),text:text.trim()};
  }).sort((a,b)=>a.time-b.time||a.id.localeCompare(b.id));
}

// Never attach a platform account or XML source to a local display name.
export const customRow = message => ({...message,type:'d',color:'16777215',custom:true});
