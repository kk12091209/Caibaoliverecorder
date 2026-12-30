import test from 'node:test';
import assert from 'node:assert/strict';
import {stableReleases,verifiedBases,checkStableDeltas} from '../scripts/stable-deltas.mjs';
import {WIN,MAC} from '../server/update-delta.js';

const release=v=>({tag_name:'v'+v,draft:false,prerelease:false});
const base=(version,revision=1)=>({version,revision,buildId:version+'-r'+revision,channel:'stable'});
const record=(version,...records)=>({version,schema:1,records});
const list=a=>({deltas:a.map(({buildId:from})=>({from}))});
const manifest=(w,m)=>({channel:'stable',platforms:{[WIN]:list(w),[MAC]:list(m)}});
const identity=a=>a;

test('recent stable sources use numeric versions, skip prereleases, drafts and old full-only clients',()=>{
  const all=['0.4.18','0.5.0','0.5.1','0.5.2','0.5.9','0.5.10','0.5.13','0.5.14','0.5.12-beta.2'].map(release);
  all.push({...release('0.5.12'),prerelease:true},{...release('0.5.11'),draft:true});
  const names=v=>stableReleases(all,v).map(r=>r.tag_name);
  assert.deepEqual(names('0.5.13'),['v0.5.10','v0.5.9','v0.5.2']);
  assert.deepEqual(names('0.5.1'),['v0.5.0']);
  assert.deepEqual(names('0.5.0'),[]);
  assert.throws(()=>stableReleases([...all,release('0.5.9')],'0.5.13'),/Duplicate/);
});

test('stable signing requires the same direct upgrades on both platforms',()=>{
  const b=[base('0.5.2'),base('0.5.1'),base('0.5.0',5)];
  const plan=record('0.5.3',...b);
  assert.deepEqual(verifiedBases(plan,'0.5.3',identity),b);
  assert.throws(()=>verifiedBases(plan,'0.5.3'));
  checkStableDeltas(manifest(b,b.toReversed()),b);
  for(const bad of [[],b.slice(1),[b[0],b[1],b[1]],[...b,base('0.4.18')]]){
    assert.throws(()=>checkStableDeltas(manifest(b,bad),b),/darwin-arm64/);
    assert.throws(()=>checkStableDeltas(manifest(bad,b),b),/win32-x64/);
  }
  for(const invalid of [[],b.toReversed(),[...b,b[0]],[b[0],b[0]],[base('0.5.0',3)],
    [base('0.5.3')],[{...b[0],channel:'beta'}],[{...b[0],buildId:'0.5.2-r9'}]]){
    assert.throws(()=>verifiedBases(record('0.5.3',...invalid),'0.5.3',identity));
  }
});
