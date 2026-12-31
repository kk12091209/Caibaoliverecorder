// Shared by live admission and offline seam checks. A FLV flag alone is not an IDR.
export function nalLengthWidth(videoHeader) {
  const header=Buffer.from(videoHeader,'base64'),end=header.length-4;
  if(end<23||header[12]!==0||header[16]!==1)return 0;
  const width=1+(header[20]&3);
  let at=22,count=header[21]&31;
  for(const type of [7,8]){
    if(!count)return 0;
    for(let i=0;i<count;i++){
      if(at+2>=end)return 0;
      const size=header.readUInt16BE(at);at+=2;
      if(!size||at+size>end||(header[at]&31)!==type)return 0;
      at+=size;
    }
    if(type===7){if(at>=end)return 0;count=header[at++];}
  }
  return width===3?0:width;
}
export function hasIdr(tag,width) {
  const end=tag.length-4;
  let idr=false;
  for(let at=16;at<end;){
    if(at+width>end)return false;
    const size=tag.readUIntBE(at,width);
    at+=width;
    if(size===0||at+size>end)return false;
    if((tag[at]&31)===5)idr=true;
    at+=size;
  }
  return idr;
}
