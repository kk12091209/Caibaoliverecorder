// Build directly from each supported public stable release. Never chain
// patches and never use an unpublished draft or beta to fill a missing slot.
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readSignedManifest} from '../server/update-trust.js';
import {installedId,WIN,MAC} from '../server/update-delta.js';
import {UPDATE_REPOSITORY,packageName,newerRelease} from '../server/updates.js';
import {createDelta} from './create-update-delta.mjs';

export const stableDepth=3;
const first={version:'0.5.0',revision:5,buildId:'0.5.0-r5'};
const stable=/^v(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;
const fail=message=>{throw new Error(message);};
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const compare=(a,b)=>a.version===b.version?0:newerRelease(a,b)?-1:1;

export function stableReleases(releases,version){
  if(!stable.test('v'+version))fail('Expected the destination stable version.');
  const byVersion=new Map();
  for(const r of releases){
    if(r.draft!==false||r.prerelease!==false||!stable.test(r.tag_name))continue;
    const v=r.tag_name.slice(1);
    if(!newerRelease({version},{version:v})||newerRelease({version:first.version},{version:v}))continue;
    if(byVersion.has(v))fail('Duplicate stable version: '+v);
    byVersion.set(v,{version:v,release:r});
  }
  return [...byVersion.values()].sort(compare).slice(0,stableDepth).map(item=>item.release);
}

function asset(release,name){
  const items=release.assets.filter(a=>a.name===name);
  const f=items[0];
  if(items.length!==1||f.state!=='uploaded'||!Number.isSafeInteger(f.size)||f.size<=0||
     !/^sha256:[a-f0-9]{64}$/.test(f.digest)||!Number.isSafeInteger(f.id)||f.id<=0)fail('Missing published asset: '+name);
  return f;
}

// Only the public project and its published attachments are read by the planner.
// Signing and package generation work offline with the signed records below.
export function planStableBases(version){
  const api=(endpoint,...args)=>execFileSync('gh',['api','repos/'+UPDATE_REPOSITORY+'/'+endpoint,...args],
    {timeout:90000,maxBuffer:32*1024*1024});
  const releases=[];
  for(let page=1;;page++){
    const rows=JSON.parse(api('releases?per_page=100&page='+page));
    if(!Array.isArray(rows)||rows.length>100)fail('Invalid release history.');
    releases.push(...rows);
    if(rows.length<100)break;
  }
  const records=stableReleases(releases,version).map(release=>{
    const f=asset(release,'caibao-update.json');
    const bytes=api('releases/assets/'+f.id,'-H','Accept: application/octet-stream');
    if(f.size!==bytes.length||f.digest!=='sha256:'+digest(bytes))fail('Signed release receipt differs.');
    const signed=JSON.parse(bytes),base=readSignedManifest(signed);
    if(release.tag_name!=='v'+base.version||release.target_commitish!==base.sourceRevision)fail('Stable source mismatch.');
    for(const platform of [WIN,MAC]){
      const a=asset(release,packageName(base.version,platform)),item=base.platforms[platform];
      if(item?.name!==a.name||item.size!==a.size||'sha256:'+item.sha256!==a.digest)fail('Stable installer mismatch.');
    }
    return signed;
  });
  const plan={schema:1,version,records};
  verifiedBases(plan,version);
  return plan;
}

export function verifiedBases(plan,version,verify=readSignedManifest){
  if(plan.schema!==1||plan.version!==version||!stable.test('v'+version)||!Array.isArray(plan.records)||
     plan.records.length>stableDepth||(!plan.records.length&&newerRelease({version},{version:first.version})))
    fail('Missing or inconsistent stable history.');
  const result=[];
  for(const envelope of plan.records){
    const base=verify(envelope);
    if(base.channel!=='stable'||!stable.test('v'+base.version)||!Number.isSafeInteger(base.revision)||base.revision<1||
       base.buildId!==base.version+'-r'+base.revision||newerRelease(first,base)||
       !newerRelease({version:result.at(-1)?.version??version},{version:base.version}))fail('Invalid stable baseline.');
    result.push(base);
  }
  return result;
}

export function checkStableDeltas(manifest,bases){
  if(manifest.channel!=='stable')fail('Expected a stable manifest.');
  for(const platform of [WIN,MAC]){
    const actual=manifest.platforms[platform]?.deltas?.map(item=>item.from)??[];
    if(actual.length!==bases.length||bases.some(b=>!actual.includes(b.buildId)))
      fail('Incomplete stable delta coverage: '+platform);
  }
}

export async function buildStableDeltas(plan,platform,basesDir,current,installer,outDir,toolsRoot){
  if(![WIN,MAC].includes(platform))fail('Unsupported platform.');
  const to=await installedId(current,platform);
  const bases=verifiedBases(plan,to.split('-r')[0]);
  const paths=bases.map(b=>path.join(basesDir,b.buildId));
  for(const [i,base] of bases.entries()){
    if(await installedId(paths[i],platform)!==base.buildId)fail('Wrong installed baseline: '+base.buildId);
  }
  const result=[];
  for(const previous of paths){
    const delta=await createDelta(platform,previous,current,installer,outDir,toolsRoot);
    result.push(delta.item);
  }
  return result;
}

if(import.meta.main){
  const [cmd,file,...args]=process.argv.slice(2);
  if(cmd==='plan'&&args.length===1){
    const plan=planStableBases(args[0]);
    await fs.writeFile(file,JSON.stringify(plan,null,2)+'\n',{flag:'wx'});
    console.log(verifiedBases(plan,args[0]).map(b=>b.buildId));
  }else if(cmd==='build'&&args.length>=5){
    const plan=JSON.parse(await fs.readFile(file,'utf8'));
    console.log(JSON.stringify(await buildStableDeltas(plan,...args),null,2));
  }else fail('Use plan OUT.json VERSION or build PLAN.json PLATFORM BASES TARGET INSTALLER OUT [TOOLS].');
}
