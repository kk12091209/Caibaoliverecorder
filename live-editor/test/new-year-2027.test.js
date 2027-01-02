// REMOVE_AFTER_2027_01_10. Permanent palette coverage lives in workbench-theme.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp, fetch } from './helpers/authenticated-app.js';
import { greetingActive, greetingDeadline, greetingStart, themeAvailable } from '../shared/new-year-2027.js';
import { WORKBENCH_THEME_SETTING } from '../shared/workbench-theme.js';
import { claimNewYearGreeting } from '../server/new-year-2027.js';

test('2027 welcome • 0.5.1 opens on December 31 in Beijing and still stops on January 11', () => {
  for(const t of [Date.parse('2026-12-29T16:00:00Z'),greetingStart-1]){
    assert.equal(greetingActive(t,'beta'),true);
    assert.equal(greetingActive(t,'stable'),false);
    assert.equal(themeAvailable(t,'stable'),false);
  }
  assert.equal(greetingStart,Date.parse('2026-12-30T16:00:00Z'));
  assert.equal(greetingDeadline,Date.parse('2027-01-10T16:00:00Z'));
  for(const channel of ['stable','beta']){
    assert.equal(greetingActive(greetingStart,channel),true);
    assert.equal(greetingActive(greetingDeadline-1,channel),true);
    assert.equal(greetingActive(greetingDeadline,channel),false);
    assert.equal(themeAvailable(greetingDeadline,channel),true);
  }
});

test('2027 welcome • Jan 11 does not change old preferences', () => {
  const store={setting(key,...writes){assert.equal(writes.length,0);assert.equal(key,WORKBENCH_THEME_SETTING);return 'blue';}};
  assert.deepEqual(claimNewYearGreeting(store,greetingDeadline),{play:false,theme:'blue'});
});

test('a new workbench can play the greeting once without losing the studio default',()=>{
  const data=new Map();
  const store={setting(key,...args){if(args.length)data.set(key,args[0]);return data.get(key);},transaction:fn=>fn()};
  assert.deepEqual(claimNewYearGreeting(store,greetingStart),{play:true,theme:'studio'});
  assert.equal(data.has(WORKBENCH_THEME_SETTING),false);
  assert.deepEqual(claimNewYearGreeting(store,greetingStart+1),{play:false,theme:'studio'});
});

test('2027 welcome • migrate each existing palette once and only once', async t => {
  const data=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-ny-'));
  const start=()=>createApp({data,port:0,noRecorder:true,updatesAutoCheck:false,preparation:false,compact:false,ffmpeg:'not-launched',ffprobe:'not-launched'});
  let app=await start();
  t.after(async()=>{await app.close();await fs.rm(data,{recursive:true,force:true});});
  t.mock.method(Date,'now',()=>greetingDeadline-86400000);
  const claim=async()=>{
    const r=await fetch(app.runtime.origin+'/api/workbench-theme/new-year-2027',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    assert.equal(r.status,200);
    return r.json();
  };
  app.store.setting(WORKBENCH_THEME_SETTING,'obsidian');
  const before=app.snapshot();
  assert.equal(before.workbenchTheme,'obsidian');
  const claims=await Promise.all([claim(),claim(),claim()]);
  assert.equal(claims.filter(c=>c.play).length,1);
  assert.ok(claims.every(c=>c.theme==='newYear2027'));
  assert.equal(app.snapshot().workbenchTheme,'newYear2027');
  for (const name of ['recordingStyle','danmakuStyle','giftStyle','giftAppearance']) {
    assert.deepEqual(app.snapshot()[name],before[name]);
  }
  app.store.setting(WORKBENCH_THEME_SETTING,'green');
  await app.close();app=await start();
  assert.deepEqual(await claim(),{play:false,theme:'green'});
  assert.equal(app.snapshot().workbenchTheme,'green');
  app.store.setting(WORKBENCH_THEME_SETTING,'newYear2027');
  assert.deepEqual(claimNewYearGreeting(app.store,greetingDeadline+1),{play:false,theme:'newYear2027'});
});

test('0.5.1 replays once after a previous welcome without overwriting the chosen palette', async t => {
  const data=await fs.mkdtemp(path.join(os.tmpdir(),'caibo-ny-upgrade-'));
  const start=()=>createApp({data,port:0,noRecorder:true,updatesAutoCheck:false,preparation:false,compact:false});
  let app=await start();
  t.after(async()=>{await app.close();await fs.rm(data,{recursive:true,force:true});});
  app.store.setting('new-year-2027-welcome-seen',true);
  app.store.setting(WORKBENCH_THEME_SETTING,'blue');
  await app.close();app=await start();
  const now=Date.parse('2026-12-31T02:00:00+08:00');
  assert.deepEqual(claimNewYearGreeting(app.store,now),{play:true,theme:'blue'});
  assert.deepEqual(claimNewYearGreeting(app.store,now+1),{play:false,theme:'blue'});
  await app.close();app=await start();
  assert.deepEqual(claimNewYearGreeting(app.store,Date.parse('2027-01-01T00:00:00+08:00')),{play:false,theme:'blue'});
  assert.equal(app.store.setting('new-year-2027-welcome-seen'),true);
});

test('2027 welcome • the single-play WebP is paced at 0.8× with a matching dismiss timer', async () => {
  const bytes=await fs.readFile(new URL('../src/assets/new-year-2027/greeting.webp',import.meta.url));
  let duration=0,count=0;
  for(let offset=12;offset<bytes.length;){
    const size=bytes.readUInt32LE(offset+4);
    if(bytes.toString('ascii',offset,offset+4)==='ANMF'){
      duration+=bytes.readUIntLE(offset+20,3);
      count++;
    }
    offset+=8+size+(size%2);
  }
  assert.equal(count,90);assert.equal(duration,4500);
  const view=await fs.readFile(new URL('../src/components/NewYearGreeting.vue',import.meta.url),'utf8');
  assert.ok(view.includes('setTimeout(close, '+duration+')'));
});

test('the cleanup warning starts at the deadline, including builds made before the greeting opens',async t=>{
  let now=greetingStart-1;
  t.mock.method(Date,'now',()=>now);
  const warnings=t.mock.method(console,'warn',()=>{});
  for(const time of [greetingStart-1,greetingStart,greetingDeadline-1,greetingDeadline]){
    now=time;
    await import('../vite.config.js?build='+time);
    const alerts=warnings.mock.calls.filter(call=>String(call.arguments[0]).includes('发布前清理'));
    assert.equal(alerts.length,Number(time>=greetingDeadline));
  }
});
