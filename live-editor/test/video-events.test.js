import test from 'node:test';
import assert from 'node:assert/strict';
import { bindVideoEvents } from '../src/video-events.js';

test('switching and unmounting video layers only detach their own listeners', () => {
  const a=new EventTarget(), b=new EventTarget(), calls=[];
  const draw=e=>calls.push(e.type), play=()=>calls.push('playback');
  const events=['play','waiting','ratechange'];
  let player=bindVideoEvents(null,a,draw);
  bindVideoEvents(null,a,play,events);
  player=bindVideoEvents(player,a,draw);
  a.dispatchEvent(new Event('seeked'));
  player=bindVideoEvents(player,b,draw);
  a.dispatchEvent(new Event('play'));
  b.dispatchEvent(new Event('loadeddata'));
  b.dispatchEvent(new Event('waiting'));
  assert.deepEqual(calls,['seeked','playback','loadeddata']);
  assert.equal(bindVideoEvents(a,null,play,events),null);
  assert.equal(bindVideoEvents(player,null,draw),null);
  a.dispatchEvent(new Event('ratechange'));
  b.dispatchEvent(new Event('timeupdate'));
  assert.equal(calls.length,3);
});
