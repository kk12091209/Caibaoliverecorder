import fs from 'node:fs/promises';
import {createReadStream,createWriteStream,constants} from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
const [url,file,expected]=process.argv.slice(2);
const source=new URL(url);
if(source.protocol!=='https:'||!/^[a-f0-9]{64}$/.test(expected))throw Error('Expected HTTPS and a pinned SHA-256.');
async function digest(p){const hash=crypto.createHash('sha256');for await(const b of createReadStream(p))hash.update(b);return hash.digest('hex');}
async function download(){
  const signal=AbortSignal.timeout(240000);
  let response=await fetch(source,{signal});
  if(response.status===618&&source.hostname==='github.com'&&/^\/[^/]+\/[^/]+\/releases\/download\//.test(source.pathname)){
    // GitHub asset redirects can outlive their signed CDN URLs in a cache.
    await response.body?.cancel();
    const refreshed=new URL(source);
    refreshed.searchParams.set('caibo-download-retry',crypto.randomUUID());
    response=await fetch(refreshed,{signal,cache:'no-store'});
  }
  if(!response.ok){await response.body?.cancel();throw Error('Download HTTP '+response.status);}
  return response;
}
try{await fs.access(file);}catch{
  await fs.mkdir(path.dirname(file),{recursive:true});
  const temporary=file+'.'+crypto.randomUUID()+'.download';
  try{
    const response=await download();
    await pipeline(Readable.fromWeb(response.body),createWriteStream(temporary,{flags:'wx'}));
    if(await digest(temporary)!==expected)throw Error('Publisher checksum mismatch.');
    await fs.copyFile(temporary,file,constants.COPYFILE_EXCL);
  }finally{await fs.unlink(temporary).catch(e=>{if(e.code!=='ENOENT')throw e;});}
}
if(await digest(file)!==expected)throw Error('Tool checksum mismatch: '+file);
