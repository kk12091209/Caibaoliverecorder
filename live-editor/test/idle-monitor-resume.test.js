import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../server/store.js';
import {MultiPlatformRecorder} from '../server/multi-platform-recorder.js';

for (const unavailable of [false, true]) {
  test(`both platform timers detect a new live after idle shutdown ${unavailable ? 'throws' : 'is refused'}`, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'idle-monitor-resume-'));
    const store = new Store(root);
    const xhsUid = '1234567890abcdef12345678', xhsRoom = '570530566834076942';
    let now = Date.now(), streaming = false;
    const metadata = (roomId, ownerId) => ({roomId,ownerId,webRid:roomId,name:'测试',streaming});
    const options = {pollMs:15,now:()=>now,chat:{close(){}}};
    const recorder = new MultiPlatformRecorder(store, {
      douyin:{...options,resolver:{room:id=>metadata(id,'')}},
      xiaohongshu:{
        ...options,session:{cookie:()=>'',close(){}},
        resolver:{
          room:id=>metadata(id,xhsUid),
          resolve:()=>({uid:xhsUid,name:'测试',metadata:metadata(xhsRoom,xhsUid)}),
        },
      },
    });
    t.after(async () => {
      await recorder.close();
      store.close();
      await fs.rm(root,{recursive:true,force:true});
    });
    await recorder.start();
    // Bilibili may find a real recording or lose its API connection after
    // the two other platforms have paused their schedulers.
    recorder.bilibili.stopIdle = async () => {
      if (unavailable) throw Error('core unavailable');
      return false;
    };
    if (unavailable) await assert.rejects(recorder.stopIdle(), /core unavailable/);
    else assert.equal(await recorder.stopIdle(),false);
    await recorder.addRoom({url:'https://live.douyin.com/123'});
    await recorder.addRoom({url:'https://www.xiaohongshu.com/livestream/'+xhsRoom});
    streaming = true;
    now += 60000;
    const deadline = Date.now()+1500;
    while (!recorder.rooms.every(room=>room.streaming) && Date.now()<deadline) await delay(10);
    assert.deepEqual(recorder.rooms.map(room=>[room.platform,room.streaming]),[['douyin',true],['xiaohongshu',true]]);
  });
}
