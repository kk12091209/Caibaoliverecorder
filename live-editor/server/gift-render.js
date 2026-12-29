import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chatColors, giftMetrics, giftOpacity, giftRange } from '../shared/gift-layout.js';
import { overlayTimeExpression } from './overlay-time.js';
import { giftIconKey } from './gift-icons.js';
import {fallbackGiftArtwork} from '../shared/gift-artwork.js';
import {backgroundFrame,frameMatte,shade} from '../shared/gift-appearance.js';

const color = rgb => rgb.slice(5,7)+rgb.slice(3,5)+rgb.slice(1,3);
const word = text => String(text).replace(/[{}\\\r\n]/g, ' ');
const clock = seconds => {
  const ticks = Math.max(0,Math.round(seconds*100));
  return [Math.floor(ticks/360000),String(Math.floor(ticks/6000)%60).padStart(2,'0'),
    (ticks%6000/100).toFixed(2).padStart(5,'0')].join(':');
};
const alpha = opacity => '\\alpha&H'+Math.round((1-opacity)*255).toString(16).padStart(2,'0')+'&';

function fade(item,start,end) {
  const initial=alpha(giftOpacity(item,start)),final=alpha(giftOpacity(item,end));
  return initial===final?initial:initial+'\\t(0,'+Math.round((end-start)*1000)+','+final+')';
}

function cardPath(width,height,radius,bottom=true) {
  const r=Math.min(Math.round(radius),Math.floor(width/2),Math.floor(height/2));
  if (!r) return 'm 0 0 l '+width+' 0 '+width+' '+height+' 0 '+height;
  const k=Math.round(r*.55),x=width-r,y=height-r;
  return 'm '+r+' 0 l '+x+' 0 b '+(x+k)+' 0 '+width+' '+(r-k)+' '+width+' '+r+
    (bottom?' l '+width+' '+y+' b '+width+' '+(y+k)+' '+(x+k)+' '+height+' '+x+' '+height+
      ' l '+r+' '+height+' b '+(r-k)+' '+height+' 0 '+(y+k)+' 0 '+y:' l '+width+' '+height+' 0 '+height)+
    ' l 0 '+r+' b 0 '+(r-k)+' '+(r-k)+' 0 '+r+' 0';
}
export function giftSubtitles(track,width,height,style,{base=0,from=0,to=Infinity,fontScale=1}={}) {
  const m=giftMetrics(width,height,style);
  let output='';
  for (const segment of giftRange(track,from,to)) {
    const start=Math.max(segment.start,from),end=Math.min(segment.end,to);
    const at=clock(start-base),until=clock(end-base);
    if (at===until) continue;
    for (const item of segment.items) {
      const {x,y,w,h,entry}=item;
      const clip='\\clip('+x+','+y+','+(x+w)+','+(y+h)+')';
      const effect=fade(item,start,end);
      const add=(layer,px,py,ink,extra,content,align=7)=>{
        output+='Dialogue: '+layer+','+at+','+until+',Default,,0,0,0,,{\\an'+align+'\\pos('+px+','+py+')'+clip+
          '\\1c&H'+color(ink)+'&\\3c&H141014&\\shad0\\b1\\i0'+effect+extra+'}'+content+'\n';
      };
      if (entry.type==='sc') {
        const choice=style.tiers?.[item.tier];
        const image=choice?.background||style.backgroundKey;
        if(!image){
          add(4,x,y,item.background,'\\p1\\bord0',cardPath(w,h,m.radius)+'{\\p0}');
          add(5,x,y,item.header,'\\p1\\bord0',cardPath(w,m.head,m.radius,false)+'{\\p0}');
        }
        const ink=chatColors(item,choice,image);
        const headerSize=Math.round(m.size*.88)*fontScale;
        const titleY=y+Math.floor(m.head/2);
        add(6,x+m.pad,titleY,ink.nickname,'\\bord0\\q2\\fs'+headerSize,word(item.title),4);
        add(6,x+w-m.pad,titleY,ink.price,'\\bord0\\q2\\fs'+headerSize,word(item.price),6);
        for (const [line,text] of item.lines.entries()) {
          add(6,x+m.pad,y+m.head+m.pad+line*m.line+Math.floor(m.line/2),
            ink.body,'\\bord'+item.bodyOutline+'\\q2\\fs'+(m.size*fontScale),word(text),4);
        }
      } else {
        const ix=x+m.pad+(entry.noArtwork?0:m.icon+m.gap);
        const ink=entry.type==='guard'?'#a6dafa':'#ffffff';
        add(5,ix,y+Math.floor(h/2),ink,'\\bord'+Math.max(1,m.size*.055)+'\\q2\\fs'+(m.size*fontScale),word(item.label),4);
      }
    }
  }
  return output;
}

// Crop before scaling so even very tall or wide imports stay bounded.
function cover(w,h,radius,header,frame){
  const {x,y}=backgroundFrame(w,h,header.readUInt32BE(16),header.readUInt32BE(20),frame);
  const r=Math.min(radius,w/2,h/2);
  const mask=`hypot(max(abs(X+.5-W/2)-W/2+${r},0),max(abs(Y+.5-H/2)-H/2+${r},0))`;
  const gain=1-shade;
  return `format=rgb24,crop=${x.crop}:${y.crop}:${x.start}:${y.start},scale=${x.visible}:${y.visible},`+
    `format=rgb24,pad=${w}:${h}:${x.pad}:${y.pad}:color=${frameMatte},setsar=1,format=gbrap,`+
    `geq=r='r(X,Y)*${gain}':g='g(X,Y)*${gain}':b='b(X,Y)*${gain}':a='255*clip(${r+.5}-${mask},0,1)':interpolation=nearest`;
}

// Motion changes the coordinates, not the bitmap. Share a decoded image
// across disjoint positions. Simultaneous copies occupy separate lanes.
// A balanced expression keeps FFmpeg's parser depth logarithmic.
function coordinate(points,key){
  const changes=[];
  for(const p of points)if(changes.at(-1)?.[key]!==p[key])changes.push(p);
  function expr(a,b){
    if(b-a===1)return changes[a][key];
    const m=(a+b)>>1;
    return 'if(lt(t,'+changes[m].at.toFixed(4)+'),'+expr(a,m)+','+expr(m,b)+')';
  }
  return changes.length===1?String(changes[0][key]):"'"+expr(0,changes.length)+"'";
}

export async function giftArtwork(track,icons,width,height,style,workDir,{base=0,from=0,to=Infinity,fps}={}) {
  const m=giftMetrics(width,height,style),entries=new Map(),lanes=[];
  const headers=new Map();
  for (const segment of giftRange(track,from,to)) for (const item of segment.items) {
    const sc=item.entry.type==='sc';
    if(item.entry.noArtwork)continue;
    const choice=sc&&style.tiers?.[item.tier];
    const image=choice?.background||style.backgroundKey;
    if(sc&&!image)continue;
    const original=item.entry.icon&&giftIconKey(item.entry.icon);
    const key=sc?image:item.entry.artworkKey||
      (original&&icons?.[original]?original:item.entry.type==='guard'?'default-guard':'default-gift');
    const x=sc?item.x:item.x+m.pad,y=sc?item.y:item.y+Math.floor((item.h-m.icon)/2);
    if(sc&&!headers.has(key))headers.set(key,Buffer.from(icons[key].slice(0,32),'base64'));
    const geometry=sc?cover(item.w,item.h,m.radius,headers.get(key),choice?.frame??style.backgroundFrame):`scale=${m.icon}:${m.icon}`;
    // Quantize a fade on the original event clock; clipping the midpoint
    // first would change its alpha when a different block boundary is chosen.
    const {start,end}=segment;
    if(end<=start)continue;
    const middle=(start+end)/2;
    const interval=(a,b)=>{
      const opacity=Math.round(giftOpacity(item,(a+b)/2)*4)/4;
      a=Math.max(a,from);b=Math.min(b,to);
      if(!opacity||a>=b)return;
      const slot=key+':'+opacity+':'+geometry;
      if(!entries.has(slot))entries.set(slot,[]);
      const pool=entries.get(slot);
      let lane=pool.find(item=>item.until<=a);
      if(!lane){
        lane={key,geometry,opacity,points:[],intervals:[]};
        lanes.push(lane);pool.push(lane);
      }
      lane.until=b;
      lane.points.push({at:a-base,x,y});
      lane.intervals.push([a-base,b-base]);
    };
    if (Math.abs(giftOpacity(item,start)-giftOpacity(item,end))>.3) {
      interval(start,middle);interval(middle,end);
    } else interval(start,end);
  }
  // Only use the strip on an exact, bounded grid. Chroma in odd-sized
  // icons and image-backed SC cards must keep their separate filter paths.
  if((fps===30||fps===60)&&base===0&&to-from<=60.001&&to-from>=2&&m.icon%2===0&&
    lanes.length>=64&&lanes.every(l=>l.geometry.startsWith('scale='))){
    const atlas=await drawAtlas(lanes,icons,m.icon,workDir,from,to,fps);
    if(atlas)return atlas;
  }
  // Split unusually dense graphs using the existing video-only checkpoint
  // path. Audio is encoded once for the entire parent segment.
  if (lanes.length>90 && to-from>2) {
    throw Object.assign(new Error('礼物图标较密集，分段渲染录像。'),{code:'EXPORT_OVERLAY_EXPRESSION',filter:'礼物图标'});
  }
  const filters=[],written=new Set();
  for (const {key,geometry,opacity,intervals,points} of lanes) {
    const x=coordinate(points,'x'),y=coordinate(points,'y');
    const file='gift-'+key+'.png',name='giftart'+filters.length;
    const bitmap=icons?.[key]||fallbackGiftArtwork(key==='default-guard'?'guard':'gift');
    if(!written.has(file))await writeFile(path.join(workDir,file),Buffer.from(bitmap,'base64'));
    written.add(file);
    const enable=overlayTimeExpression(intervals,4);
    const faded=opacity<1?',format=rgba,colorchannelmixer=aa='+opacity:'';
    filters.push('null['+name+'v];movie='+file+':dec_threads=1,'+geometry+faded+'['+name+'i];['+name+'v]['+name+
      "i]overlay=x="+x+':y='+y+":eof_action=repeat:enable='"+enable+"'");
  }
  return filters.join(',');
}

// Decode each icon once, pack the opacity variants into a single YUVA strip
// and resample that immutable strip at presentation frame times. One crop
// follows each simultaneously visible item. No full-size transparent movie.
async function drawAtlas(lanes,icons,size,dir,from,to,fps){
  const positions=[],tiles=new Map(),spans=[];
  const stride=size;
  for(const lane of lanes){
    const key=lane.key+':'+lane.opacity;
    if(!tiles.has(key))tiles.set(key,{index:tiles.size,key:lane.key,alpha:lane.opacity});
    const offset=tiles.get(key).index*stride;
    for(const [i,[a,b]] of lane.intervals.entries()){
      const {x,y}=lane.points[i];
      if(Number(b.toFixed(4))>Number(a.toFixed(4)))spans.push({x,y,at:a,until:b,offset});
    }
  }
  if(!spans.length||tiles.size<2||tiles.size*stride>12000)return null;
  for(const p of spans.sort((a,b)=>a.at-b.at)){
    let slot=positions.find(item=>item.until<=p.at);
    if(!slot){slot={points:[],intervals:[]};positions.push(slot);}
    slot.until=p.until;
    slot.points.push(p);slot.intervals.push([p.at,p.until]);
  }
  if(positions.length>16||positions.length*3>lanes.length)return null;
  const graph=['null[base0]'];
  const assets=Map.groupBy(tiles.values(),tile=>tile.key);
  if(assets.size>64)return null;
  for(const [key,list] of assets){
    const file='gift-'+key+'.png';
    const bitmap=icons?.[key]||fallbackGiftArtwork(key==='default-guard'?'guard':'gift');
    await writeFile(path.join(dir,file),Buffer.from(bitmap,'base64'));
    const split=list.length>1?',split='+list.length:'';
    graph.push('movie='+file+':dec_threads=1'+split+list.map(({index})=>'[bitmap'+index+']').join(''));
  }
  for(const {index,alpha} of tiles.values()){
    const fade=alpha<1?',format=rgba,colorchannelmixer=aa='+alpha:'';
    graph.push('[bitmap'+index+']scale='+size+':'+size+fade+',format=yuva420p[tile'+index+']');
  }
  const start=Math.round(from*fps),end=Math.round(to*fps);
  const split=positions.length===1?'':',split='+positions.length;
  graph.push([...tiles.values()].map(t=>'[tile'+t.index+']').join('')+'hstack=inputs='+tiles.size+':shortest=1,loop=loop='+(end-start-1)+':size=1:start=0,settb=expr=1/'+fps+',setpts=N+'+start+split+
    positions.map((_,i)=>'[strip'+i+']').join(''));
  for(const [i,{intervals,points}] of positions.entries()){
    graph.push('[strip'+i+']crop=w='+size+':h='+size+':x='+coordinate(points,'offset')+':y=0:exact=1[piece'+i+']');
    graph.push('[base'+i+'][piece'+i+']overlay=x='+coordinate(points,'x')+':y='+coordinate(points,'y')+
      ":eof_action=repeat:enable='"+overlayTimeExpression(intervals,4)+"'"+(i+1<positions.length?'[base'+(i+1)+']':''));
  }
  return graph.join(';');
}
