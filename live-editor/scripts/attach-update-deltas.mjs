// Optional pre-upload step. Keep the original native report and all its
// acceptance evidence intact. The release signer checks the uploaded bytes.
import fs from 'node:fs/promises';
import path from 'node:path';
import {hashFile,regular,MAC,WIN} from '../server/update-delta.js';
import {packageName} from '../server/updates.js';
import {readJson,withDeltas} from './create-update-manifest.mjs';

export async function attachDeltas(input,output,descriptors) {
  const report=await readJson(input);
  const platform=path.basename(input)==='windows-build.json'?WIN:
    path.basename(input)==='macos-build.json'?MAC:null;
  if(!platform||!descriptors.length||descriptors.length>8||report.deltas!==undefined)
    throw new Error('Expected an original native report and one to eight verified delta descriptors.');
  const name=packageName(report.version,platform),full=report.assets?.[name];
  if(!full)throw new Error('Missing native installer evidence.');
  const assets=[];
  report.deltas=[];
  for(const file of descriptors){
    const item=await readJson(file);
    if(!item?.name||item.name+'.json'!==path.basename(file))throw new Error('Invalid descriptor name.');
    const patch=await regular(await fs.realpath(path.dirname(file)),item.name);
    assets.push({state:'uploaded',name:item.name,digest:'sha256:'+await hashFile(patch),size:(await fs.stat(patch)).size});
    report.deltas.push(item);
  }
  withDeltas({assets},report,platform,{name,sha256:full.sha256,size:full.bytes});
  await fs.writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
}

if(import.meta.main){
  const [input,output,...descriptors]=process.argv.slice(2);
  if(!output)throw new Error('Usage: attach-update-deltas.mjs nativeReport newReport delta.json [...]');
  await attachDeltas(input,output,descriptors);
}
