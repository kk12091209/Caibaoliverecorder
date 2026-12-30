// A fixed-size observation attached to the existing FLV reader. No additional
// media reads, per-packet allocations, decoder or writes during the live scan.
// Advisory only: every export must still verify its own source and snapshot.
const rates=[96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350];

export function startTrackScan(){
  return {version:1,video:0,audio:0,keys:0,rate:0,continuous:true,changes:0,examples:[]};
}

export function observeHeader(scan,tag,changed,time){
  if(changed){
    scan.changes++;
    if(scan.examples.length<8)scan.examples.push({track:tag[0]===8?'audio':'video',time});
  }
  if(tag[0]!==8)return;
  const config=tag.length>=19?tag.readUInt16BE(13):0;
  const rate=rates[(config>>7)&15];
  if((config>>11)!==2||!rate||(config&7)!==0||![1,2].includes((config>>3)&15))scan.continuous=false;
  if(scan.audio&&scan.rate!==rate)scan.continuous=false;
  scan.rate=rate||0;
}

export function observePacket(scan,tag,ms) {
  if(tag[0]===8){
    if(!scan.audio)scan.audioStart=ms;
    if(scan.continuous&&(!scan.rate||tag[11]>>4!==10||tag[12]!==1||ms==null||
      Math.abs(ms-scan.audioStart-scan.audio*1024000/scan.rate)>2)){
      scan.continuous=false;scan.audioGap=ms;
    }
    scan.audioEnd=ms;scan.audio++;
  }else if(tag[12]===1){
    if(!scan.video)scan.videoStart=ms;
    if(tag[11]>>4===1)scan.keys++;
    scan.videoEnd=ms;scan.video++;
  }
}

// Save one small hint only after the durable source has been sealed. An
// interrupted/resumed index with an unknown prefix gets no optimistic hint.
export function finishTrackScan(store,source,state){
  if(!state.scan||!state.scan.video)return;
  try{
    store.run("INSERT OR REPLACE INTO settings(key,value) SELECT ?,? WHERE EXISTS(SELECT 1 FROM sources WHERE id=? AND closed=2 AND pos=?)",
      'export-scan:'+source.id,JSON.stringify({...state.scan,pos:state.pos}),source.id,state.pos);
  }catch{ /* Missing forecasts must never fail a recording. */ }
}

export function readTrackScan(store,source){
  const scan=store.setting?.('export-scan:'+source.id);
  return scan?.version===1&&source.closed===2&&scan.pos===source.pos?scan:null;
}
