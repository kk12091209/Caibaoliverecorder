export const MAX_RADIO_SEATS=30;
export const LEGACY_RADIO_LAYOUT=27;
export const RADIO_SCENE=5;
export const CHORUS_SCENE=9;

// Old originals may contain only occupied seats, without a saved room roster.
export const archivedRadioCapacity=layoutId=>layoutId===26?9:layoutId===LEGACY_RADIO_LAYOUT?8:undefined;
export const validRadioLayoutId=id=>Number.isSafeInteger(id)&&id>0;

export const RADIO_WIDTH=720;
export const RADIO_HEIGHT=1280;
export const radioIdentity=person=>person?.linkId||person?.id;
const regularRows=[.568,.763,.9];
const minimumGuests=8;

// Order by the original microphone position, then pack occupied cards into
// consecutive display seats. Identity stays with the original participant.
export function radioSeats(participants) {
  const positioned=new Map(),unplaced=[];
  for(const person of participants){
    if(person.empty===true)continue;
    if(!Number.isSafeInteger(person.position)||person.position<0){
      if(person.id||person.linkId||person.name)unplaced.push(person);
      continue;
    }
    positioned.set(person.position,positioned.has(person.position)?null:person);
  }
  const people=[...positioned].sort(([a],[b])=>a-b).flatMap(([,person])=>person?[person]:[]).concat(unplaced);
  const owners=people.filter(person=>person.owner===true),legacyHosts=unplaced.filter(person=>person.host===true);
  const host=owners.length===1?owners[0]:positioned.get(0)||(legacyHosts.length===1?legacyHosts[0]:null);
  const guests=people.filter(person=>person!==host).slice(0,MAX_RADIO_SEATS-1);
  const count=Math.max(minimumGuests,guests.length);
  return Array.from({length:count+1},(_,position)=>({
    person:position===0?host:guests[position-1],position,anchor:radioAnchor(position,count)
  }));
}

function radioAnchor(position,capacity) {
  const width=RADIO_WIDTH,height=RADIO_HEIGHT;
  if(position===0)return [width*.5,height*.295,width*.25,width*.047,width*.72];
  const index=position-1;
  if(capacity<=12)return [width*(.155+.23*(index%4)),height*regularRows[Math.floor(index/4)],width*.145,width*.035,width*.215];
  const columns=capacity>20?5:4, colWidth=width*.92/columns;
  const rowHeight=height*.51/Math.ceil(capacity/columns),row=Math.floor(index/columns);
  const rowSeats=Math.min(columns,capacity-row*columns);
  return [width*.5+colWidth*(index%columns+.5-rowSeats/2),height*.45+rowHeight*(row+.42),
    Math.min(colWidth*.65,rowHeight*.55),Math.min(width*.035,colWidth*.16,rowHeight*.17),colWidth*.94];
}
