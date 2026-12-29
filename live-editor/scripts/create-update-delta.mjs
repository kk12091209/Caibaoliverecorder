// Offline only. Old and new directories must be the outputs of verified releases.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';
import {
  MAC,WIN,MAC_INDEX,WIN_INDEX,MAGIC,hashFile,regular,installedId,
  verifyWindows,reconstructMac,deltaName,validDelta,safePath
} from '../server/update-delta.js';
import {newerRelease,packageName} from '../server/updates.js';

const json=data=>JSON.stringify(data,null,2)+'\n';
const build=id=>({version:id.split('-r')[0],revision:Number(id.split('-r')[1]),buildId:id});
const signCheck=bundle=>execFileSync('/usr/bin/codesign',['--verify','--deep','--strict',bundle]);

// Identically sized FFmpeg binaries often differ in just a few build fields.
// Keep small, fixed offsets only. Other files use normal Inno compression.
async function sparseComponent(previous,current,row){
  if(!/^程序组件\/runtime\/ffmpeg\/[\w.-]+\.(exe|dll)$/.test(row.path)||
    row.bytes<65536||row.bytes>64*1024**2)return;
  const source=await regular(previous,row.path);
  if((await fs.stat(source)).size!==row.bytes)return;
  const old=await fs.readFile(source),next=await fs.readFile(await regular(current,row.path));
  const edits=[];
  for(let offset=0;offset<next.length;offset+=4096){
    const block=next.subarray(offset,offset+4096);
    if(block.equals(old.subarray(offset,offset+4096)))continue;
    edits.push({offset,data:block.toString('base64')});
    if(edits.length>16||edits.length*4096>row.bytes/4)return;
  }
  if(edits.length)return {name:path.basename(row.path),sha256:row.sha256,bytes:row.bytes,edits};
}

export async function windowsDeltaStage(previous,current,stage,descriptor) {
  const before=new Map((await verifyWindows(previous,descriptor.base)).map(v=>[v.path,v.sha256]));
  const rows=await verifyWindows(current,descriptor.result);
  await fs.mkdir(stage);
  const sparse=[];
  let changed=0;
  for(const row of [...rows,{path:WIN_INDEX}]){
    if(row.path!==WIN_INDEX && row.path!=='录播机.exe' && row.path!=='程序组件/LICENSE' && before.get(row.path)===row.sha256)continue;
    const patch=before.has(row.path)&&sparse.length<32?await sparseComponent(previous,current,row):null;
    if(patch){sparse.push(patch);changed++;continue;}
    const target=path.join(stage,row.path);
    await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.copyFile(await regular(current,row.path),target,fs.constants.COPYFILE_EXCL);
    changed++;
  }
  if(sparse.length){
    const include=sparse.map(p=>'Source: "{tmp}\\delta-'+p.sha256+'.bin"; DestDir: "{app}\\程序组件\\runtime\\ffmpeg"; DestName: "'+p.name+'"; Flags: external ignoreversion; ExternalSize: '+p.bytes+'; Hash: "'+p.sha256+'"');
    await fs.writeFile(path.join(path.dirname(stage),'blocks.iss'),'\uFEFF'+include.join('\r\n')+'\r\n',{flag:'wx'});
    await fs.writeFile(path.join(path.dirname(stage),'blocks.json'),JSON.stringify(sparse),{flag:'wx'});
  }
  return {files:rows.length+1,changed,sparse:sparse.length};
}

async function macFiles(root,dir='Contents',output=[],directories=[]) {
  const folder=await fs.lstat(path.join(root,dir));
  if(!folder.isDirectory()||folder.isSymbolicLink())throw new Error('Unexpected app directory.');
  directories.push({path:dir,mode:folder.mode&0o777});
  for(const name of (await fs.readdir(path.join(root,dir))).sort()){
    const file=safePath(dir+'/'+name);
    const stat=await fs.lstat(path.join(root,file));
    if(stat.isDirectory())await macFiles(root,file,output,directories);
    else{
      const source=await regular(root,file);
      output.push({path:file,bytes:stat.size,mode:stat.mode&0o777,sha256:await hashFile(source)});
    }
  }
  return output;
}

export async function macDeltaFile(previous,current,dest,descriptor,to) {
  const base=new Map((await macFiles(previous)).map(f=>[f.path,f.sha256]));
  const directories=[],files=await macFiles(current,'Contents',[],directories),parts=[];
  let packed=0;
  for(const file of files){
    file.packed=0;
    if(base.get(file.path)===file.sha256)continue;
    if(file.bytes>256*1024**2)throw new Error('Component too large for incremental delivery.');
    const data=await fs.readFile(await regular(current,file.path));
    if(createHash('sha256').update(data).digest('hex')!==file.sha256)throw new Error('Build changed during packaging.');
    let part=gzipSync(data,{level:9});
    // Equal-length binaries may differ in only a few bytes. Compress the
    // byte differences if that beats replacing the entire component.
    if(base.has(file.path)&&data.length>=16384&&data.length<=64*1024**2){
      const old=await regular(previous,file.path);
      if((await fs.stat(old)).size===data.length){
        const diff=await fs.readFile(old);
        for(let i=0;i<diff.length;i++)diff[i]^=data[i];
        const encoded=gzipSync(diff,{level:9});
        if(encoded.length<part.length*.85){file.xor=true;part=encoded;}
      }
    }
    packed+=part.length;
    if(packed>256*1024**2)throw new Error('Use the full installer for this update.');
    parts.push(part);file.packed=part.length;
  }
  const index=gzipSync(Buffer.from(JSON.stringify({schema:1,platform:MAC,from:descriptor.from,to,files,directories,mode:(await fs.stat(current)).mode&0o777})),{level:9});
  const prefix=Buffer.alloc(12);
  prefix.write(MAGIC);prefix.writeUInt32BE(index.length,8);
  const handle=await fs.open(dest,'wx');
  try{for(const bytes of [prefix,index,...parts])await handle.writeFile(bytes);}
  finally{await handle.close();}
  return {files:files.length,changed:parts.length};
}

export async function createDelta(platform,previousRoot,currentRoot,installer,outDir,toolsRoot) {
  if(platform!==MAC&&platform!==WIN)throw new Error('Unsupported desktop target.');
  const previous=await fs.realpath(previousRoot),current=await fs.realpath(currentRoot);
  const from=await installedId(previous,platform),to=await installedId(current,platform);
  const name=deltaName(platform,from,to),target=build(to);
  if(!name||!newerRelease(target,build(from))||path.basename(installer)!==packageName(target.version,platform))
    throw new Error('Require a newer matching installer.');
  const index=platform===WIN?WIN_INDEX:MAC_INDEX;
  const item={schema:1,from,name,base:await hashFile(await regular(previous,index)),
    result:await hashFile(await regular(current,index)),full:await hashFile(installer)};
  const output=path.resolve(outDir);
  await fs.mkdir(output,{recursive:true});
  const temp=path.join(output,'.delta-'+randomUUID());
  await fs.mkdir(temp,{mode:0o700});
  try{
    const patch=path.join(temp,name);
    let stats;
    if(platform===WIN){
      if(process.platform!=='win32'||!toolsRoot)throw new Error('Windows requires native Inno Setup tools.');
      const stage=path.join(temp,'package');
      stats=await windowsDeltaStage(previous,current,stage,item);
      execFileSync('pwsh.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',
        fileURLToPath(new URL('./build-installer.ps1',import.meta.url)),
        '-Stage',stage,'-ToolsRoot',path.resolve(toolsRoot),'-Version',target.version,
        '-OutputRoot',temp,'-BaseName',name.slice(0,-4),'-DeltaBaseSHA',item.base],{stdio:'inherit'});
    }else{
      signCheck(previous);signCheck(current);
      stats=await macDeltaFile(previous,current,patch,item,to);
      const stage=path.join(temp,'verify.app');
      await fs.mkdir(stage);
      await reconstructMac(previous,stage,patch,item,to);
      signCheck(stage);
    }
    item.size=(await fs.stat(patch)).size;
    item.sha256=await hashFile(patch);
    if(!validDelta(item,platform,to,{size:(await fs.stat(installer)).size,sha256:item.full}))
      throw new Error('Delta too large or invalid. Publish only the full installer.');
    await fs.copyFile(patch,path.join(output,name),fs.constants.COPYFILE_EXCL);
    await fs.writeFile(path.join(output,name+'.json'),json(item),{flag:'wx'});
    return {platform,to,...stats,item};
  }finally{await fs.rm(temp,{recursive:true,force:true});}
}

if(import.meta.main){
  const [platform,previous,current,installer,dest,tools]=process.argv.slice(2);
  if(!dest)throw new Error('Usage: create-update-delta.mjs platform previousDir nextDir fullInstaller outputDir [windowsToolsRoot]');
  console.log(json(await createDelta(platform,previous,current,installer,dest,tools)));
}
