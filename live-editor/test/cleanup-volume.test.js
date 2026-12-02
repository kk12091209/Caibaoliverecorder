import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { readCleanupVolume } from '../server/cleanup-volume.js';

const root = path.join(os.tmpdir(), 'volume proof');
const fsId = '12345678-abcd-4123-8123-123456789abc';
const partId = 'abcdef01-2345-4789-abcd-0123456789ab';
const rootStat = dev => ({dev, ino:42n, isDirectory:() => true});

test('macOS uses the mounted filesystem identity across device renumbering and checks the device and directory still agree', async () => {
  let dev=1n, partition=partId, pathDev=dev;
  const run=async (exe,args) => {
    if (exe==='/bin/df') {
      assert.deepEqual(args,['-P',root]);
      return {stdout:'Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk7s1 1024 0 1024 0% /Volumes/test image\n'};
    }
    assert.deepEqual(args,['info','-plist','/dev/disk7s1']);
    return {stdout:`<dict><key>VolumeUUID</key><string>${fsId}</string><key>DiskUUID</key><string>${partition}</string></dict>`};
  };
  const stat=async file => file===root ? rootStat(pathDev) : {isBlockDevice:()=>true, rdev:dev};
  const read=()=>readCleanupVolume(root,{platform:'darwin',run,stat});
  const original=await read();
  assert.match(original,/^darwin:[a-f0-9]{64}$/);
  dev=11n;assert.equal(await read(),null);
  pathDev=dev;assert.equal(await read(),original);
  partition=fsId;assert.notEqual(await read(),original);
  partition='unknown';assert.equal(await read(),null);
  partition=partId;
  let lookups=0;
  assert.equal(await readCleanupVolume(root,{platform:'darwin',run,stat:async file=>file===root ?
    rootStat(++lookups===1?11n:12n) : {isBlockDevice:()=>true,rdev:11n}}),null);
});

test('Windows pairs the volume GUID with the disk ID and refuses an unavailable provider', async () => {
  const volume=String.raw`\\?\Volume{${fsId}}`+'\\';
  let response={volume,disk:'drive-id-one'};
  const stat=async()=>rootStat(15n);
  const run=async(_exe,_args,opts)=>{
    assert.equal(opts.env.CAIBO_CLEANUP_VOLUME_ROOT,root);
    return {stdout:JSON.stringify(response)};
  };
  const read=()=>readCleanupVolume(root,{platform:'win32',run,stat});
  const original=await read();
  assert.match(original,/^win32:[a-f0-9]{64}$/);
  response={volume:volume.toUpperCase(),disk:'DRIVE-ID-ONE'};
  assert.equal(await read(),original);
  response.disk='other-physical-drive';
  assert.notEqual(await read(),original);
  response.disk='';
  assert.equal(await read(),null);
  assert.equal(await readCleanupVolume(root,{platform:'win32',stat,run:async()=>{throw Error('Unavailable');}}),null);
  let started=false;
  assert.equal(await readCleanupVolume(root,{platform:'win32',signal:AbortSignal.abort(),stat,run:async()=>{started=true;}}),null);
  assert.equal(started,false);
});
