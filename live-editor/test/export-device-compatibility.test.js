import test from 'node:test';
import assert from 'node:assert/strict';
import {detectExportEncoder} from '../server/export-encoding.js';
import {exportPower,foregroundRenderConcurrency,automaticExtraWorkers,softwareThreadBudget} from '../server/foreground-render-policy.js';
import {canOverlap} from '../server/export-overlap.js';
import {cooperativeRenderer} from '../server/dense-ass.js';

const GiB=1024**3,windows=['h264_nvenc','h264_qsv','h264_amf'];
const resources=async()=>({cores:12,total:32*GiB,available:12*GiB});
const sample=(source='windows-native')=>({supported:true,source,acPower:true,lowPowerMode:false,sampledAt:Date.now()});
const parts=Array.from({length:16},()=>({}));
const plan=encoder=>({fullExport:true,automatic:true,profile:{encoder,width:720,height:1280,fps:60},
  sourceExport:{duration:960,entries:[{}],canCopyOriginal:true}});
const machine=()=>({idlePolicy:{resources},exportLoad:async()=>sample(),exportContext:{getStore:()=>({})}});
const probe=(platform,arch,supported,max=2)=>detectExportEncoder(async args=>{
  const outputs=args.filter(arg=>arg==='-frames:v').length;
  if(!args.includes(supported)||outputs>max)throw Error('hardware not available');
  assert.equal(args.filter(x=>x===supported).length,outputs);
},{platform,arch,allowSingle:true});

test('a Windows GPU must pass a real encode command shape; no vendor can activate the Apple helper',async()=>{
  for(const id of windows){
    const encoder=await probe('win32','x64',id);
    const job=plan(encoder),media=machine();
    assert.equal(encoder.id,id);
    assert.equal(await exportPower(media,encoder),'normal');
    assert.equal(await foregroundRenderConcurrency(job,parts,{resources}),2);
    assert.equal(await automaticExtraWorkers(media,job,parts),undefined);
    assert.equal(cooperativeRenderer({...media,ffmpeg:'C:/tools/ffmpeg.exe'},{codec:'h264',pixelFormat:'yuv420p',videoStreams:1,audioStreams:0}),undefined);
    const limited=await probe('win32','x64',id,1);
    assert.equal(limited.maxSessions,1);
    assert.equal(await foregroundRenderConcurrency(plan(limited),parts,{resources}),1);
    assert.equal(await canOverlap(media,{mode:'dual'},plan(limited),parts),false);
  }
});

test('Apple silicon, Intel Mac and software-only results obey their own session caps',async()=>{
  const vt='h264_videotoolbox';
  for(const [arch,sessions,cap] of [['arm64',2,4],['x64',2,2],['arm64',1,1],['x64',1,1]]){
    const encoder=await probe('darwin',arch,vt,sessions);
    assert.equal(encoder.id,vt);
    assert.equal(await foregroundRenderConcurrency({...plan(encoder),automatic:false},parts,{resources}),cap);
    if(arch==='x64')assert.equal(await automaticExtraWorkers(machine(),plan(encoder),parts),undefined);
  }
  for(const [platform,arch] of [['win32','x64'],['win32','arm64'],['darwin','x64'],['darwin','arm64']]){
    const encoder=await probe(platform,arch,'none');
    assert.equal(encoder.id,'libx264');
    assert.equal(await foregroundRenderConcurrency(plan(encoder),parts,{resources}),1);
    assert.equal(await canOverlap(machine(),{mode:'dual'},plan(encoder),parts),false);
  }
});

test('spare software threads reserve both the decoder and a share of each host for other work',()=>{
  for(const [cores,load,threads] of [[8,.1,0],[10,.4,3],[10,.41,2],[10,.5,2],[10,.51,1],[10,.6,1],
    [10,.61,0],[16,.5,3],[16,.65,1],[32,.7,0],[32,.1,3],[10,NaN,0]])assert.equal(softwareThreadBudget(cores,load),threads);
});

test('manual and automatic runs reserve memory for interaction on every encoder family',async()=>{
  for(const id of [...windows,'h264_videotoolbox'])for(const automatic of [true,false]){
    const p={...plan({hardware:true,id}),automatic};
    for(const low of [{cores:2},{total:4*GiB},{available:GiB}]){
      assert.equal(await foregroundRenderConcurrency(p,parts,{resources:async()=>({...await resources(),...low})}),1);
    }
    assert.equal(await foregroundRenderConcurrency(p,parts,{resources,recording:true}),1);
    assert.equal(await foregroundRenderConcurrency(p,parts,{resources,power:'conserve'}),1);
    assert.ok(await foregroundRenderConcurrency(p,parts,{resources,power:'unknown'})<=2);
  }
});

test('battery, missing measurements, stale readings and hot Macs block extra copy work',async()=>{
  for(const id of [...windows,'h264_videotoolbox']){
    const mac=id==='h264_videotoolbox',p=plan({hardware:true,id});
    const healthy=mac?{...sample('macos-native'),thermal:'nominal'}:sample();
    const states=[[{},'normal'],[{lowPowerMode:true},'conserve'],[{acPower:false},'conserve'],
      [{supported:false},'unknown'],[{sampledAt:0},'unknown'],[{source:'other'},'unknown']];
    if(mac)states.push([{thermal:'serious'},'conserve'],[{thermal:'critical'},'conserve'],[{thermal:undefined},'unknown']);
    for(const [patch,expect] of states){
      const host={...machine(),exportLoad:async()=>({...healthy,...patch})};
      p.power=await exportPower(host,p.profile.encoder);
      assert.equal(p.power,expect);
      assert.equal(await canOverlap(host,{mode:'dual'},p,parts),expect==='normal');
    }
    assert.equal(await exportPower({...machine(),exportLoad:async()=>{throw Error('missing');}},p.profile.encoder),'unknown');
  }
});
