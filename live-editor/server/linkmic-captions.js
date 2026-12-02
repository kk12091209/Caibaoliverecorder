import {isRadioStage,linkmicCards,radioColors} from '../shared/linkmic-labels.js';

function assTime(seconds) {
  const cs=Math.max(0,Math.round(seconds*100)),s=Math.floor(cs/100);
  return `${Math.floor(s/3600)}:${String(Math.floor(s/60)%60).padStart(2,'0')}:${String(s%60).padStart(2,'0')}.${String(cs%100).padStart(2,'0')}`;
}
const escapeText=text=>text.replace(/\\/g,'＼').replace(/{/g,'｛').replace(/}/g,'｝').replace(/\r|\n/g,' ');
const colorTag=rgb=>`\\1c&H${rgb.slice(5,7)}${rgb.slice(3,5)}${rgb.slice(1,3)}&`;

function nameDrawing(g,text,y,size,color='') {
  const align=g.align==='center'?2:g.align==='left'?1:3;
  return `{\\an${align}\\pos(${g.x.toFixed(2)},${y.toFixed(2)})\\fs${size.toFixed(2)}${color}\\clip(${Math.ceil(g.left)},${Math.ceil(g.top)},${Math.floor(g.right)},${Math.floor(g.bottom)})}${escapeText(text)}`;
}

function ellipse(x,y,w,h,color) {
  const a=w/2,b=h/2,k=.552285;
  const point=(u,v)=>u.toFixed(2)+' '+v.toFixed(2);
  const path='m '+point(a,0)+' b '+[
    [a+a*k,0,w,b-b*k,w,b],[w,b+b*k,a+a*k,h,a,h],
    [a-a*k,h,0,b+b*k,0,b],[0,b-b*k,a-a*k,0,a,0],
  ].map(c=>[point(c[0],c[1]),point(c[2],c[3]),point(c[4],c[5])].join(' ')).join(' ');
  return `{\\an7\\pos(${x.toFixed(2)},${y.toFixed(2)})\\bord0\\shad0${colorTag(color)}\\p1}${path}{\\p0}`;
}

// Store one set of intervals for each unchanged drawing. A speaking change on
// one microphone must not duplicate all eight names and avatar bases.
function makeTrack(events,width,height,{base=0,from=0,to=Infinity,sourceWidth=width,sourceHeight=height},bases) {
  const drawings=new Map();
  function add(layer,drawing,start,end){
    const key=layer+'|'+drawing;
    if(!drawings.has(key))drawings.set(key,{layer,drawing,intervals:[]});
    const intervals=drawings.get(key).intervals,previous=intervals.at(-1);
    if(previous && start>=previous[0] && start<=previous[1]+.00001)previous[1]=Math.max(previous[1],end);
    else intervals.push([start,end]);
  }
  for(const event of events) {
    const start=Math.max(from,event.time)-base,end=Math.min(to,event.end)-base;
    if(end<=start || (bases&&!isRadioStage(event)))continue;
    for(const g of linkmicCards(event,width,height,sourceWidth,sourceHeight)){
      if(!bases){
        if(g.text)add(2,nameDrawing(g,g.text,g.y,g.size,g.ink?colorTag(g.ink):''),start,end);
        if(g.caption)add(2,nameDrawing(g,g.caption,g.captionY,g.captionSize,colorTag(radioColors.caption)),start,end);
      }else if(g.radio && !g.textOnly){
        const {avatarX:x,avatarY:y,avatarSize:s}=g;
        const r=s*(g.speaking ? 0.05 : 0.018);
        add(0,ellipse(x-r,y-r,s+2*r,s+2*r,g.speaking?radioColors.speaking:radioColors.border),start,end);
        add(1,ellipse(x,y,s,s,g.occupied?radioColors.avatar:radioColors.empty),start,end);
        if(g.occupied){
          add(2,ellipse(x+.38*s,y+.24*s,.24*s,.24*s,radioColors.silhouette),start,end);
          add(2,ellipse(x+.26*s,y+.53*s,.48*s,.28*s,radioColors.silhouette),start,end);
        }
      }
    }
  }
  if(bases&&!drawings.size)return '';
  const lines=[];
  for(const {layer,drawing,intervals} of drawings.values())for(const [start,end] of intervals)
    lines.push(`Dialogue: ${layer},${assTime(start)},${assTime(end)},Anchor,,0,0,0,,${drawing}\n`);
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${width}\nPlayResY: ${height}\nWrapStyle: 2\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Anchor,Microsoft YaHei,16,&H00FFFFFF,&H00FFFFFF,&H80000000,&H90000000,0,0,0,0,100,100,0,0,1,1,1,3,0,0,0,1\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`+lines.join('');
}

export const linkmicAss=(events,width,height,options={})=>makeTrack(events,width,height,options,false);
export const radioSeatBasesAss=(events,width,height,options={})=>makeTrack(events,width,height,options,true);
