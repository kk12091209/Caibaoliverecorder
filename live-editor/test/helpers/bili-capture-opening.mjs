// Offline test entry. The test runner supplies a symlink to the verified
// bundle's server directory beside a private copy of these test helpers.
import assert from 'node:assert/strict';
import {createInterface} from 'node:readline';
import {Store} from '../../server/store.js';
import {BilibiliPlatform} from '../../server/bilibili-platform.js';
import {loopbackCapture} from './bili-capture-process.mjs';

const [port,room,ffmpeg]=process.argv.slice(2);
assert.equal(room,'25034104');
const store=new Store(process.cwd());
const platform=new BilibiliPlatform(store,{port:0,bilibiliEngine:'caibo',ffmpeg,
  lifecycle:{spawn:loopbackCapture(Number(port))}});
const check=()=>platform.api('room/'+room+'/probe-auto-recording',{});
const commands=createInterface({input:process.stdin});
try {
  assert(await platform.start(),platform.error);
  assert.equal((await check()).checked,true);
  assert.equal((await platform.api('room'))[0].streaming,false);
  console.log('standby-ready');
  for await (const command of commands) {
    if (command==='probe') {
      const checks=await Promise.all([check(),check()]);
      assert.ok(checks.every(value=>value.checked));
      console.log('probe-complete');
    } else if (command==='refresh') {
      assert.equal((await check()).checked,true);
      assert.equal((await platform.api('room'))[0].streaming,false);
      console.log('offline-confirmed');
    } else if (command==='quit') break;
    else throw Error('Unexpected fixture command');
  }
} finally {
  commands.close();
  if (platform.capture) await platform.stopForExit(await platform.roomsForExit());
  platform.close();
  store.close();
}
