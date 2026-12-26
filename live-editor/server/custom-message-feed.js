import { customRow } from '../shared/custom-messages.js';
import { compareFeed, feedKey } from './feed-cursor.js';

// Merge before limiting the page. Use the same cursor order for equal times.
export function mergeCustomRows(rows, items, {from,to,search,limit,at,page,sender}) {
  if (!items?.length || sender) return rows;
  const needle=search.toLowerCase(),before=page?.direction==='before',cursor=page?.cursor;
  const added=[];
  for(const item of items) {
    if(item.time<from||item.time>to)continue;
    if(needle&&!item.user.toLowerCase().includes(needle)&&!item.text.toLowerCase().includes(needle))continue;
    const row=customRow(item);
    if(cursor){
      const key=feedKey(row);
      const order=row.time-cursor.time||(key<cursor.key?-1:key>cursor.key?1:0);
      if(before?order>=0:order<=0)continue;
    }
    added.push(row);
  }
  if(!added.length)return rows;
  const combined=rows.concat(added);
  if(!page&&Number.isFinite(at)){
    combined.sort((a,b)=>Math.abs(a.time-at)-Math.abs(b.time-at)||compareFeed(a,b));
    return combined.slice(0,limit).sort(compareFeed);
  }
  combined.sort(compareFeed);
  return before?combined.slice(-limit):combined.slice(0,limit);
}
