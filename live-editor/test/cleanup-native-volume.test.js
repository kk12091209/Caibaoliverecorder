import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';

import {Store} from '../server/store.js';
import {fingerprint} from '../server/storage-files.js';
import {readCleanupVolume} from '../server/cleanup-volume.js';
import {retryDeferredCleanup} from '../server/deferred-cleanup.js';

const run = promisify(execFile);
// Explicit opt-in. Windows requires an elevated shell with the Storage module.
// In live-editor: $env:CAIBO_TEST_NATIVE_CLEANUP_VOLUME='1'; node --test test/cleanup-native-volume.test.js
const enabled = process.env.CAIBO_TEST_NATIVE_CLEANUP_VOLUME === '1';

async function macImage(base, mount) {
  const image = path.join(base, 'test.dmg');
  const hdiutil = (...args) => run('/usr/bin/hdiutil', args);
  await hdiutil('create', '-size', '16m', '-fs', 'HFS+', '-volname', 'CaiboCleanupQA', image);
  let activeMount;
  return {
    mount,
    async attach(readOnly = false, location = mount) {
      await fs.mkdir(location, {recursive:true});
      await hdiutil('attach', '-nobrowse', ...(readOnly ? ['-readonly'] : []), '-mountpoint', location, image);
      activeMount = location;
    },
    async detach() {
      if (activeMount) { await hdiutil('detach', activeMount); activeMount = undefined; }
    },
  };
}

async function recording(store, name) {
  const session = store.createSession({status:'finished', title:name});
  const file = path.join(store.root, 'originals', name+'.flv');
  await fs.mkdir(path.dirname(file), {recursive:true});
  await fs.writeFile(file, name);
  const source = store.addSource(session.id, file, 0, session.created, true);
  store.run('UPDATE sources SET closed=2 WHERE id=?', source.id);
  // Existing releases wrote this identity during compaction. Test those upgraded libraries too.
  store.run('INSERT INTO source_storage(source,fingerprint) VALUES(?,?)',source.id,fingerprint(await fs.stat(file,{bigint:true})));
  return {session, file};
}

const missing = file => assert.rejects(fs.stat(file), {code:'ENOENT'});
const receiptCount = store => store.get('SELECT COUNT(*) AS n FROM deferred_cleanup').n;

test('macOS 原片子盘在首次清点前离线，接回只读盘时仍保留凭据，恢复可写后补清', {
  skip: !enabled || process.platform!=='darwin', timeout:60000,
}, async () => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-native-submount-')));
  const store = new Store(path.join(base,'library'));
  let disk;
  try {
    disk = await macImage(base,path.join(store.root,'originals'));
    await disk.attach();
    const {session,file} = await recording(store,'original-on-removable-disk');
    await disk.detach();
    store.confirmDeletion(session.id);
    const cleared = await store.deleteSession(session.id,true,{batch:true});
    assert.equal(cleared.pending,false);
    assert.equal(cleared.deferredFiles,1);
    assert.equal(cleared.deletedFiles,0);
    // A same-name file in the mount-point directory belongs to this library's local disk.
    await fs.mkdir(disk.mount,{recursive:true});
    await fs.writeFile(file,'local replacement');
    await retryDeferredCleanup(store);
    assert.equal(await fs.readFile(file,'utf8'),'local replacement');
    assert.equal(receiptCount(store),1);
    await disk.attach(true);
    await retryDeferredCleanup(store);
    assert.equal(await fs.readFile(file,'utf8'),session.title);
    assert.equal(receiptCount(store),1);
    await disk.detach();
    await disk.attach();
    assert.equal((await retryDeferredCleanup(store)).deletedFiles,1);
    await missing(file);
    assert.equal(receiptCount(store),0);
    await disk.detach();
    assert.equal(await fs.readFile(file,'utf8'),'local replacement');
  } finally {
    store.close();
    await disk?.detach();
    await fs.rm(base,{recursive:true,force:true});
  }
});

async function windowsImage(base) {
  const image = path.join(base,'fixture.vhd');
  const powershell = path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const invoke = async (script, extra={}) => (await run(powershell,
    ['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop'; "+script],
    {env:{...process.env,CAIBO_QA_IMAGE:image,...extra},windowsHide:true})).stdout.trim();
  // DiskPart only creates a brand-new virtual disk file. All later operations obtain
  // their disk/partition object from this exact image; no host disk number is accepted.
  const script = path.join(base,'create.txt');
  // Server 2022 DiskPart reads this script as plain text. A UTF-16 BOM
  // makes it reject the first command before it creates the fixture VHD.
  assert.match(image,/^[\x20-\x7e]+$/,'Set TEMP to an ASCII path for the DiskPart fixture.');
  await fs.writeFile(script, 'create vdisk file="'+image+'" maximum=96 type=expandable\r\nexit\r\n', {flag:'wx',encoding:'ascii'});
  await run(path.join(process.env.SystemRoot,'System32','diskpart.exe'),['/s',script],{windowsHide:true});
  let attached = false;
  const disk = {
    async attach(readOnly=false) {
      await invoke('Mount-DiskImage -ImagePath $env:CAIBO_QA_IMAGE -Access '+(readOnly?'ReadOnly':'ReadWrite')+' | Out-Null');
      attached = true;
    },
    async detach() {
      if(attached){await invoke('Dismount-DiskImage -ImagePath $env:CAIBO_QA_IMAGE | Out-Null');attached=false;}
    },
    async letter() {
      const letter=await invoke('(Get-DiskImage -ImagePath $env:CAIBO_QA_IMAGE | Get-Disk | Get-Partition | Where-Object DriveLetter).DriveLetter');
      assert.match(letter,/^[A-Z]$/i);
      return letter.toUpperCase();
    },
    async moveLetter(target) {
      const cmd='$p=@(Get-DiskImage -ImagePath $env:CAIBO_QA_IMAGE | Get-Disk | Get-Partition | Where-Object DriveLetter); '+
        'if($p.Count -ne 1){throw "Expected a single test partition"}; '+
        '$taken=@([IO.DriveInfo]::GetDrives() | ForEach-Object { $_.Name.Substring(0,1) }); '+
        '$target=$env:CAIBO_QA_LETTER; if(!$target){$target=@(90..68 | ForEach-Object { [char]$_ } | Where-Object { $taken -notcontains [string]$_ })[0]}; '+
        'if(!$target -or $taken -contains $target){throw "No free test drive letter"}; $p[0] | Set-Partition -NewDriveLetter $target';
      await invoke(cmd,{CAIBO_QA_LETTER:target??''});
    },
  };
  try {
    await disk.attach();
    await invoke('$d=@(Get-DiskImage -ImagePath $env:CAIBO_QA_IMAGE | Get-Disk); '+
      'if($d.Count -ne 1 -or $d[0].PartitionStyle -ne "RAW" -or $d[0].IsBoot -or $d[0].IsSystem){throw "Expected the empty test VHD"}; '+
      '$d[0] | Initialize-Disk -PartitionStyle MBR -PassThru | New-Partition -UseMaximumSize -AssignDriveLetter | '+
      'Format-Volume -FileSystem NTFS -NewFileSystemLabel CaiboCleanupQA -Confirm:$false | Out-Null');
    return disk;
  } catch(error){await disk.detach();throw error;}
}

test('原库整卷离线和换挂载位置时保留待办，只读接入再恢复可写后补清', {
  skip: !enabled || !['win32','darwin'].includes(process.platform), timeout:180000,
}, async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-native-drive-')));
  let disk,old,store;
  try {
    const windows=process.platform==='win32';
    disk=windows ? await windowsImage(base) : await macImage(base,path.join(base,'original-disk'));
    if(!windows)await disk.attach();
    const letter=windows ? await disk.letter() : null;
    const mount=windows ? letter+':\\' : disk.mount;
    const oldRoot=path.join(mount,'library');
    old=new Store(oldRoot);
    assert.match(await readCleanupVolume(oldRoot) ?? '', /^(darwin|win32):[a-f0-9]{64}$/);
    const {session,file}=await recording(old,'old-source');
    const unlink=fs.unlink.bind(fs);
    const lock=t.mock.method(fs,'unlink',async candidate=>{
      if(candidate===file)throw Object.assign(new Error('initial test lock'),{code:'EBUSY'});
      return unlink(candidate);
    });
    try {await assert.rejects(old.deleteSession(session.id,true),{code:'EBUSY'});}
    finally {lock.mock.restore();}
    old.close();old=null;
    const current=path.join(base,'current');
    await fs.mkdir(current);
    await fs.copyFile(path.join(oldRoot,'editor.sqlite'),path.join(current,'editor.sqlite'));
    await disk.detach();
    await missing(windows ? mount : oldRoot);
    store=new Store(current);
    const twin=path.join(current,'originals','old-source.flv'),output=path.join(base,'done.mp4');
    await fs.mkdir(path.dirname(twin),{recursive:true});
    await fs.writeFile(twin,'new recording');
    await fs.writeFile(output,'exported recording');
    const batch=await store.deleteSession(session.id,true,{batch:true});
    assert.equal(batch.pending,false);
    assert.equal(batch.deferredFiles,1);
    assert.equal(batch.deletedFiles,0);
    if(!windows){
      // A different volume at exactly the old path must leave the original ticket intact.
      const other=path.join(base,'other-image');
      await fs.mkdir(other);
      const substitute=await macImage(other,mount);
      try{
        await substitute.attach();
        await fs.mkdir(path.dirname(file),{recursive:true});
        await fs.writeFile(file,'unrelated volume');
        await retryDeferredCleanup(store);
        assert.equal(await fs.readFile(file,'utf8'),'unrelated volume');
        assert.equal(receiptCount(store),1);
      }finally{await substitute.detach();}
    }
    let alternate=path.join(base,'changed-mount');
    if(windows){
      await disk.attach();
      if(await disk.letter()===letter)await disk.moveLetter();
      alternate=(await disk.letter())+':\\';
    }else{
      await disk.attach(false,alternate);
    }
    assert.notEqual(alternate,mount);
    const alternateFile=path.join(alternate,path.relative(mount,file));
    await retryDeferredCleanup(store);
    assert.equal(await fs.readFile(alternateFile,'utf8'),session.title);
    assert.equal(receiptCount(store),1);
    if(windows)await disk.moveLetter(letter);
    await disk.detach();
    await disk.attach(true);
    if(windows)assert.equal(await disk.letter(),letter);
    await retryDeferredCleanup(store);
    assert.equal(await fs.readFile(file,'utf8'),session.title);
    assert.equal(receiptCount(store),1);
    await disk.detach();
    await disk.attach();
    assert.equal((await retryDeferredCleanup(store)).deletedFiles,1);
    assert.equal(receiptCount(store),0);
    await missing(file);
    assert.equal(await fs.readFile(twin,'utf8'),'new recording');
    assert.equal(await fs.readFile(output,'utf8'),'exported recording');
  }finally{
    store?.close();old?.close();await disk?.detach();
    await fs.rm(base,{recursive:true,force:true});
  }
});
