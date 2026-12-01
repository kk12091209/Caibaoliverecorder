import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../server/store.js';
import {DouyinPlatform} from '../server/douyin-platform.js';
import {DouyinResolver} from '../server/douyin-room.js';
import {XiaohongshuPlatform} from '../server/xiaohongshu-platform.js';
import {XiaohongshuResolver} from '../server/xiaohongshu-room.js';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const camera = {main:{x:0,y:.25,w:.5,h:.5},camera:{x:.75,y:.25,w:.25,h:1/3}};

async function mediaFixture(root) {
  const parts = path.join(root, 'part-%d.ts');
  execFileSync(ffmpeg, ['-v','error','-f','lavfi','-i','testsrc2=size=160x96:rate=12',
    '-f','lavfi','-i','sine=sample_rate=44100','-t','6','-threads','1','-c:v','libx264','-g','12',
    '-bf','0','-sc_threshold','0','-c:a','aac','-f','segment','-segment_times','1',parts]);
  const short = await fs.readFile(path.join(root,'part-0.ts'));
  const healthy = await fs.readFile(path.join(root,'part-1.ts'));
  const shortFlv = execFileSync(ffmpeg, ['-v','error','-f','mpegts','-i','pipe:0','-c','copy',
    '-bsf:a','aac_adtstoasc','-flvflags','no_duration_filesize+no_sequence_end','-f','flv','pipe:1'], {input:short});
  return {short, healthy, shortFlv};
}

function decodedHashes(input, track) {
  return execFileSync(ffmpeg, ['-v','error','-i','pipe:0','-map','0:' + track + ':0','-f','framemd5','pipe:1'],
    {input, encoding:'utf8'}).split('\n').filter(line=>line.startsWith('0,')).map(line=>line.split(',').at(-1).trim());
}

function douyin(store, roomId, uid, origin, options) {
  let revision = 0;
  const resolver = new DouyinResolver({request:async url=>{
    if (String(url) === 'https://live.douyin.com/') return new Response('page',{headers:{'set-cookie':'ttwid=fixture'}});
    const query = '?sig=' + ++revision;
    return Response.json({status_code:0,data:{data:[{id_str:roomId,owner:{id_str:uid},status:2,stream_url:{
      pull_datas:{camera:{extension:{game_clip:camera.main,camera_clip:camera.camera},
        stream_data:{data:{origin:{main:{flv:origin + '/camera.flv' + query,sdk_params:{VCodec:'h264'}}}}}}},
      hls_pull_url:origin + '/mixed.m3u8' + query,
    }}]}});
  }});
  return new DouyinPlatform(store,{ffmpeg,douyin:{...options,resolver},
    douyinFollow:{discovery:{observe:async()=>({state:'unknown'})}}});
}

function xiaohongshu(store, roomId, uid, origin, backupOrigin, options) {
  let revision = 0;
  const session = {cookie:()=>'',profile:async()=>({streaming:false}),close:async()=>{}};
  const resolver = new XiaohongshuResolver({session,request:async()=>{
    const query = '?sig=' + ++revision;
    const page = {liveStream:{liveStatus:'success',roomData:{hostInfo:{nickName:'测试'},
      roomInfo:{roomId,status:2,monetizeType:0,joinLimitTypes:[0],
        deeplink:'xhsdiscover://live_audience?room_id=' + roomId + '&host_id=' + uid,
        pullConfig:{h264:[{master_url:origin + '/live/9999.m3u8',
          backup_urls:[origin,backupOrigin].map(host=>host+'/live/'+roomId+'.m3u8'+query)}]},
      }}}};
    return new Response('<script>window.__INITIAL_STATE__='+JSON.stringify(page)+'</script>');
  }});
  return new XiaohongshuPlatform(store,{ffmpeg,xiaohongshu:{...options,session,resolver}});
}

for (const platform of ['douyin','xiaohongshu']) test(platform + ' switches a short live recording to a healthy signed route in the same broadcast', async t=>{
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'caibo-short-route-'));
  const store = new Store(root);
  const release = Promise.withResolvers();
  let adapter;
  t.after(async()=>{release.resolve();await adapter?.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  const fixture = await mediaFixture(root);
  const isDouyin = platform === 'douyin';
  const roomId = '570530566834076942', uid = isDouyin ? '3456' : '1234567890abcdef12345678';
  const first = isDouyin ? 'https://pull-test.douyincdn.com' : 'https://first.xhscdn.com';
  const second = isDouyin ? first : 'https://other.xhscdn.com';
  const shortPath = isDouyin ? '/camera.flv' : '/live/'+roomId+'.m3u8';
  const healthyPath = isDouyin ? '/mixed.m3u8' : shortPath;
  const attempts = [], playlists = new Set();
  let now = Date.now();
  const options = {now:()=>now,pollMs:60000,watchdogMs:60000,chat:{start(){},stop(){},close(){}},
    request:async (raw,init)=>{
      const url = new URL(raw);
      assert.equal(new Headers(init.headers).has('Cookie'),false);
      if (url.pathname.endsWith('/short.ts')) return new Response(fixture.short);
      if (url.pathname.endsWith('/healthy.ts')) return new Response(fixture.healthy);
      const short = url.origin === first && url.pathname === shortPath;
      assert.ok(short || url.origin === second && url.pathname === healthyPath, 'unexpected candidate '+url.pathname);
      if (short && isDouyin) {
        attempts.push('short');
        let sent = false;
        return new Response(new ReadableStream({pull(controller) {
          if (sent) controller.error(Error('CDN disconnected'));
          else {sent=true;controller.enqueue(fixture.shortFlv);}
        }},{highWaterMark:0}));
      }
      const reload = playlists.has(url.href);
      if (!reload) {attempts.push(short?'short':'healthy');playlists.add(url.href);}
      if (!short && reload) await release.promise;
      return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:'+(short?'1,\nshort.ts':'5,\nhealthy.ts')+'\n'+(reload?'#EXT-X-ENDLIST':''));
    }};
  adapter = isDouyin ? douyin(store,roomId,uid,first,options) : xiaohongshu(store,roomId,uid,first,second,options);
  adapter.start();
  const webRid = isDouyin ? '123' : roomId;
  const url = isDouyin ? 'https://live.douyin.com/'+webRid : 'https://www.xiaohongshu.com/livestream/'+roomId;
  await adapter.addRoom({url});
  const room = adapter.core.entries.get(webRid);
  await room.active;
  assert.deepEqual(attempts,['short']);
  const [session] = store.sessions();
  assert.ok(session);
  assert.equal(store.sources(session.id).length,1);
  now += 5000;
  await adapter.core.poll(true);
  // The second input accepts the latest signed address and remains open while metadata is polled again.
  const deadline = Date.now()+8000;
  while (!room.progress?.bytes && room.active && Date.now()<deadline) {
    await delay(10);
  }
  assert.deepEqual(attempts,['short','healthy']);
  assert.ok(room.recording && room.progress.bytes>0);
  await adapter.core.poll(true);
  assert.deepEqual(attempts,['short','healthy']);
  release.resolve();
  await room.active;
  const sources = store.sources(session.id);
  assert.equal(store.sessions().length,1);
  assert.equal(sources.length,2);
  const [a,b] = sources;
  assert.equal(store.setting('linkmic-owner:'+b.id).roomId,roomId);
  for (const s of sources) assert.equal(store.setting('linkmic-owner:'+s.id).id,uid);
  if (isDouyin) assert.deepEqual(store.setting('recording-camera:'+a.id),camera);
  assert.equal(store.setting('recording-camera:'+b.id),undefined);
  for (const [s,expected] of [[a,fixture.short],[b,fixture.healthy]]) {
    assert.equal(s.error,'');
    const recorded = await fs.readFile(s.path);
    for (const track of ['v','a']) assert.deepEqual(decodedHashes(recorded,track),decodedHashes(expected,track));
  }
});
