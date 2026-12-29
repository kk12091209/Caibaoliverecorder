// Also runs in the private update helper, outside the installed application.
// Keep this module self-contained and limited to built-in Node APIs.
import fs from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createGunzip, gunzipSync} from 'node:zlib';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';

export const WIN='win32-x64', MAC='darwin-arm64';
export const WIN_INDEX='程序组件/release-manifest.json';
export const MAC_INDEX='Contents/_CodeSignature/CodeResources';
export const MAGIC='CBDELTA1';
const id=/^\d{1,5}\.\d{1,5}\.\d{1,5}-r[1-9]\d{0,4}$/;
const hex=/^[a-f0-9]{64}$/;
const invalid=()=>{throw new Error('增量更新文件与应用不匹配。');};
const positive=(n,limit)=>Number.isSafeInteger(n)&&n>0&&n<=limit;
const same=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;

export function deltaName(platform,from,to) {
  if(![MAC,WIN].includes(platform)||typeof from!=='string'||typeof to!=='string'||!id.test(from)||!id.test(to)||from===to)return '';
  return 'Caibo-'+platform+'-'+from+'-to-'+to+(platform===WIN?'.delta.exe':'.cbdelta');
}

export function validDelta(item,platform,to,full) {
  return item?.schema===1 && !!item.name && item.name===deltaName(platform,item.from,to) &&
    positive(item.size,Math.min(256*1024**2,Math.floor(full.size*.85))) &&
    [item.base,item.result,item.sha256].every(s=>typeof s==='string'&&hex.test(s)) &&
    item.full===full.sha256;
}

export function safePath(name) {
  if(typeof name!=='string'||!name||name.length>1024||name.split('/').some(part=>
    !part||part==='.'||part==='..'||/[\\:\x00-\x1f"<>|?*]|[ .]$/.test(part)||
    /^(?:com[1-9]|lpt[1-9]|con|aux|nul|prn)(?:\.|$)/i.test(part)))invalid();
  return name;
}

// Never trust paths from an old manifest until its signed digest has matched.
export async function regular(root,name) {
  const file=path.join(root,safePath(name));
  let p=root;
  for(const part of name.split('/')){
    p=path.join(p,part);
    const s=await fs.lstat(p);
    if(s.isSymbolicLink()||(p===file?!s.isFile()||s.nlink!==1:!s.isDirectory()))invalid();
  }
  if(!same(await fs.realpath(file),file))invalid();
  return file;
}

export async function hashFile(file) {
  const handle=await fs.open(file,'r');
  try{
    const hash=createHash('sha256');
    for await(const bytes of handle.createReadStream({autoClose:false}))hash.update(bytes);
    return hash.digest('hex');
  }finally{await handle.close();}
}

export async function installedId(root,platform) {
  const name=platform===MAC?'Contents/Resources/live-editor/package.json':'程序组件/live-editor/package.json';
  const file=await regular(root,name);
  if(!positive((await fs.stat(file)).size,256*1024))invalid();
  const info=JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,''));
  const value=info.version+'-r'+info.buildRevision;
  if(!id.test(value))invalid();
  return value;
}

export async function checkBase(root,platform,item) {
  const canonical=await fs.realpath(root);
  if((await fs.lstat(root)).isSymbolicLink()||await installedId(canonical,platform)!==item.from)invalid();
  const file=await regular(canonical,platform===MAC?MAC_INDEX:WIN_INDEX);
  if(!positive((await fs.stat(file)).size,2*1024**2)||await hashFile(file)!==item.base)invalid();
  if(platform===WIN){
    const marker=await regular(canonical,'程序组件/installation-owner.txt');
    if((await fs.stat(marker)).size>4096)invalid();
    const [owner,dir]=(await fs.readFile(marker,'utf8')).replace(/^\uFEFF/,'').split(/\r?\n/);
    if(owner!=='Caibo.LiveRecorder'||!dir||!same(path.resolve(dir),canonical))invalid();
  }
}

export function windowsEntries(bytes) {
  if(!positive(bytes.length,2*1024**2))invalid();
  const m=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
  if(m.layoutVersion!==2||m.architecture!=='win-x64'||m.componentDirectory!=='程序组件'||
    !Array.isArray(m.files)||!positive(m.files.length,10000))invalid();
  const names=new Set();
  for(const entry of m.files){
    const p=safePath(entry.path),key=p.toLowerCase();
    if(names.has(key)||!Number.isSafeInteger(entry.bytes)||entry.bytes<0||!hex.test(entry.sha256)||
      !(p==='录播机.exe'||p==='使用说明.txt'||p.startsWith('程序组件/'))||
      /(^|\/)(?:data|originals|exports|卸载|installation-owner\.txt|release-manifest\.json)(?:\/|$)/i.test(p))invalid();
    names.add(key);
  }
  for(const name of ['录播机.exe','程序组件/live-editor/package.json','程序组件/runtime/node/node.exe','程序组件/license']){
    if(!names.has(name))invalid();
  }
  return m.files;
}

export async function verifyWindows(root,indexHash) {
  const index=await regular(root,WIN_INDEX);
  if(!positive((await fs.stat(index)).size,2*1024**2))invalid();
  const bytes=await fs.readFile(index);
  if(createHash('sha256').update(bytes).digest('hex')!==indexHash)invalid();
  const rows=windowsEntries(bytes);
  for(const row of rows){
    const file=await regular(root,row.path);
    if((await fs.stat(file)).size!==row.bytes||await hashFile(file)!==row.sha256)invalid();
  }
  return rows;
}

export function validateMacIndex(meta,item,to,total) {
  if(meta.schema!==1||meta.platform!==MAC||meta.from!==item.from||meta.to!==to||
     !Array.isArray(meta.files)||!positive(meta.files.length,6000))invalid();
  const directoryMode=m=>Number.isInteger(m)&&m>=0o700&&m<=0o777&&(m&0o022)===0;
  if(!directoryMode(meta.mode)||!Array.isArray(meta.directories)||!positive(meta.directories.length,3000))invalid();
  const names=new Set();
  for(const row of meta.directories){
    const name=safePath(row.path),key=name.normalize('NFC').toLowerCase();
    if((name!=='Contents'&&!name.startsWith('Contents/'))||names.has(key)||!directoryMode(row.mode))invalid();
    names.add(key);
  }
  let output=0,packed=0;
  for(const row of meta.files){
    const name=safePath(row.path),key=name.normalize('NFC').toLowerCase();
    if(!name.startsWith('Contents/')||names.has(key)||!hex.test(row.sha256)||
      (row.xor!==undefined&&(row.xor!==true||!row.packed))||
      !Number.isSafeInteger(row.bytes)||row.bytes<0||row.bytes>256*1024**2||
      !Number.isSafeInteger(row.mode)||row.mode<0||row.mode>0o777||
      !Number.isSafeInteger(row.packed)||row.packed<0||row.packed>256*1024**2)invalid();
    names.add(key);output+=row.bytes;packed+=row.packed;
  }
  if(output>1024**3||packed!==total||meta.files.find(f=>f.path===MAC_INDEX)?.sha256!==item.result||
     !names.has('contents/info.plist')||!names.has('contents/macos/caibodesktop')||
     !names.has('contents/resources/live-editor/package.json'))invalid();
}

async function readBytes(handle,count,position) {
  const data=Buffer.alloc(count);
  let read=0;
  while(read<count){
    const {bytesRead}=await handle.read(data,read,count-read,position+read);
    if(!bytesRead)invalid();
    read+=bytesRead;
  }
  return data;
}

// Rebuild a new bundle from the signed target inventory. Never overlay the old
// bundle, never hard-link, and never inherit files missing from the target.
export async function reconstructMac(root,stage,file,item,to,{signal}={}) {
  const source=await fs.realpath(root);
  if((await fs.lstat(stage)).isSymbolicLink()||!same(await fs.realpath(stage),stage)||(await fs.readdir(stage)).length)invalid();
  await checkBase(source,MAC,item);
  const input=await fs.open(file,'r');
  try{
    const prefix=await readBytes(input,12,0),size=prefix.readUInt32BE(8);
    if(prefix.toString('ascii',0,8)!==MAGIC||!positive(size,1024**2))invalid();
    const compressed=await readBytes(input,size,12);
    const meta=JSON.parse(gunzipSync(compressed,{maxOutputLength:4*1024**2}).toString('utf8'));
    let cursor=12+size;
    validateMacIndex(meta,item,to,(await input.stat()).size-cursor);
    for(const dir of meta.directories){
      const folder=path.join(stage,dir.path);
      if(!same(await fs.realpath(path.dirname(folder)),path.dirname(folder)))invalid();
      await fs.mkdir(folder,{mode:0o700});
    }
    for(const row of meta.files){
      signal?.throwIfAborted();
      const dest=path.join(stage,row.path),parent=path.dirname(dest);
      if(!same(await fs.realpath(parent),parent))invalid();
      const hash=createHash('sha256');
      let count=0;
      const check=new Transform({transform(chunk,encoding,done){
        count+=chunk.length;
        if(count>row.bytes)return done(new Error('增量文件超出预期大小。'));
        hash.update(chunk);done(null,chunk);
      }});
      const old=row.packed&&!row.xor?null:await fs.open(await regular(source,row.path),'r');
      try {
        const streams=!row.packed?[old.createReadStream({autoClose:false})]:
          [input.createReadStream({start:cursor,end:cursor+row.packed-1,autoClose:false}),createGunzip()];
        if(row.xor){
          if((await old.stat()).size!==row.bytes)invalid();
          let offset=0;
          streams.push(new Transform({transform(chunk,_,done){
            readBytes(old,chunk.length,offset).then(bytes=>{
              offset+=chunk.length;
              for(let i=0;i<chunk.length;i++)bytes[i]^=chunk[i];
              done(null,bytes);
            },done);
          }}));
        }
        await pipeline(...streams,check,createWriteStream(dest,{flags:'wx',mode:0o600}),{signal});
        if(count!==row.bytes||hash.digest('hex')!==row.sha256)invalid();
        await fs.chmod(dest,row.mode);
      }finally{await old?.close();}
      cursor+=row.packed;
    }
    for(const dir of meta.directories.reverse())await fs.chmod(path.join(stage,dir.path),dir.mode);
    await fs.chmod(stage,meta.mode);
    if(await installedId(stage,MAC)!==to)invalid();
  }finally{await input.close();}
}
