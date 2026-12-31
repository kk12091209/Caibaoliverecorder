import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { requiredRecorderFiles } from '../scripts/verify-desktop-core.mjs';
import { recorderExecutable, recorderHost } from '../server/recorder-runtime.js';

import { uniqueCore, windowsCoreQuery, windowsCoreStop } from '../server/local-endpoint.js';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import path from 'node:path';

const read = name => fs.readFile(new URL('../' + name, import.meta.url), 'utf8');

test('Mac package metadata roundtrips byte-for-byte through the release packager',async()=>{
  // build-macos.sh ensures older update helpers can see buildRevision and
  // writes two-space JSON. The release audit compares the original bytes.
  const source=(await read('package.json')).replaceAll('\r\n','\n');
  const info=JSON.parse(source);
  info.buildRevision ??= 1;
  assert.equal(JSON.stringify(info,null,2)+'\n',source);
});

// Native launchers and the offline installer must retain their own compiled
// allowlists. Never derive process ownership from an editable runtime file.
test('historical core identity is reserved for ownership checks and old upgrade receipts',async()=>{
  const project=await read('../Caibo.Recorder/Caibo.Recorder.csproj');
  assert.ok(project.includes('<AssemblyName>'+recorderHost+'</AssemblyName>'));
  const win=await read('desktop/RuntimeDependencies.cs');
  assert.ok(win.includes('RecorderExecutable = "'+recorderExecutable('win32')+'"'));
  const backend=await read('desktop/BackendService.cs');
  assert.ok(backend.includes('RuntimeDependencies.RecorderPath(root)'));
  assert.ok(backend.includes('bili-capture-worker.js'));
  assert.doesNotMatch(backend,/Resolve\(root, "recorder"/);
  const swift=await read('desktop-macos/ProcessOwnership.swift');
  assert.ok(swift.includes('static let host = "'+recorderExecutable('darwin')+'"'));
  assert.ok(swift.includes('RecorderRuntime.bundledPath'));
  for (const file of ['desktop-macos/Backend.swift','desktop-macos/Repair.swift']) {
    const contents=await read(file);
    assert.match(contents,/RecorderRuntime\.required/);
    assert.doesNotMatch(contents,/RecorderRuntime\.(executable|bundledPath)/);
  }
  const fallback=await read('launch.ps1');
  assert.match(fallback,/bili-capture-worker\.js/);
  assert.doesNotMatch(fallback,/Resolve-RuntimeTool 'recorder'/);
  const installer=await read('installer/UpgradeAssets.cs');
  assert.ok(installer.includes('HostName = "'+recorderHost+'"'));
  // These are the original baseline identities read by pre-delta releases.
  const deployed = ['BililiveRecorder.Cli.exe','BililiveRecorder.Cli.deps.json',
    'BililiveRecorder.Cli.dll','BililiveRecorder.Core.dll','BililiveRecorder.Flv.dll'];
  const pinned=requiredRecorderFiles('win32');
  assert.equal(pinned.length,new Set(pinned).size);
  for(const file of deployed){
    assert.ok(pinned.includes(file),file);
    assert.ok(installer.replaceAll('HostName + "', '"'+recorderHost).includes('"'+file+'"'),file);
  }
});

test('both desktop builds and the source archive retain the recorder compatibility layer', async()=>{
  assert.ok((await read('scripts/package-source.ps1')).includes("'Caibo.Recorder/DesktopConfig.cs'"));
  assert.ok((await read('scripts/build-windows-ci.ps1')).includes('test/core-config-upgrade.test.js'));
  assert.ok((await read('scripts/create-macos-build-report.py')).includes('test/core-config-upgrade.test.js'));
  for (const file of ['scripts/build-release.ps1','scripts/build-windows-ci.ps1','scripts/build-macos.sh']) {
    const source=await read(file);
    assert.match(source,/verify-capture-package\.mjs/);
    assert.doesNotMatch(source,/dotnet publish|runtime[\\/]recorder|Get-CaiboRecorderHost/i);
  }
  assert.ok((await read('scripts/dev-env.sh')).includes('CAIBO_RECORDER_HOST="'+recorderHost+'"'));
  assert.deepEqual(JSON.parse(await read('package.json')).recorderRuntime,{engine:'caibo'});
  for (const file of ['server/recording-engines.js','server/bilibili-config.js',
    'server/recording-sessions.js','server/flv-normalizer.js','shared/bilibili-status.js']){
    assert.ok((await read(file)).length>0);
  }
});

test('only a single unambiguous core can be adopted and only a known empty result permits launch',()=>{
  const identity={executable:'approved',directory:'originals'}, one={pid:123,port:45231};
  assert.equal(uniqueCore(identity,[]),null);
  assert.deepEqual(uniqueCore(identity,[{...one,executable:'untrusted'}]),{...identity,...one});
  for (const candidates of [undefined,null,{},[one,one],[null],[{pid:0,port:45231}],[{...one,port:6000}]]){
    assert.throws(()=>uniqueCore(identity,candidates),{code:'RECORDER_OWNERSHIP_UNCERTAIN'});
  }
});

const powershell=process.platform==='win32' ? path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  : process.env.CAIBO_TEST_PWSH;
if (powershell) test('Windows process selection ignores another installation and never sends command-line data to the editor',()=>{
  const identity={executable:'C:/sample x/recorder.exe',directory:'C:/sample x/originals'};
  const query=(n,extra='')=>execFileSync(powershell,['-NoProfile','-NonInteractive','-Command',`
    function Get-CimInstance {
      param($ClassName,$Filter)
      [pscustomobject]@{ProcessId=2; ExecutablePath="other"; CommandLine=" run --http-bind http://127.0.0.1:42321 C:/other/originals"}
      ${extra}
      [pscustomobject]@{ProcessId=3; ExecutablePath=$env:CAIBO_CORE_EXE; CommandLine=" run --http-bind http://127.0.0.1:42321 C:/other/originals"}
      for($i=0; $i -lt ${n}; ++$i) {
        [pscustomobject]@{ProcessId=400+$i; ExecutablePath=$env:CAIBO_CORE_EXE;
          CommandLine='"C:/sample x/recorder.exe" run --http-bind "http://127.0.0.1:42321" --http-basic-user editor --http-basic-pass placeholder --enable-file-browser false "C:/sample x/originals"'}
      }
    }
    ${windowsCoreQuery}`],{encoding:'utf8',windowsHide:true,timeout:15000,stdio:'pipe',env:{
      ...process.env,CAIBO_CORE_EXE:identity.executable,CAIBO_CORE_DIRECTORY:identity.directory,
    }});
  assert.deepEqual(JSON.parse(query(0)),[]);
  // The same data in another installation is a conflict, not an empty result.
  assert.throws(()=>query(0,`[pscustomobject]@{ProcessId=7;ExecutablePath="other";CommandLine='other run --http-bind http://127.0.0.1:41234 "C:/sample x/originals"'}`));
  assert.throws(()=>query(0,`[pscustomobject]@{ProcessId=8;ExecutablePath=$env:CAIBO_CORE_EXE;CommandLine=$null}`));
  assert.throws(()=>query(0,`[pscustomobject]@{ProcessId=9;ExecutablePath=$env:CAIBO_CORE_EXE;CommandLine='core run --http-bind http://127.0.0.1:41234 --http-bind http://127.0.0.1:42345 "C:/sample x/originals"'}`));
  assert.deepEqual(JSON.parse(query(1)),[{pid:400,port:42321}]);
  assert.throws(()=>uniqueCore(identity,JSON.parse(query(2))),{code:'RECORDER_OWNERSHIP_UNCERTAIN'});
});

if (powershell) test('Windows stop verifies port and process identity again before closing its own disposable child',
  {timeout:45000},async t=>{
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
    const finished=once(child,'exit');
    t.after(async()=>{
      if(child.exitCode===null && child.signalCode===null)child.kill();
      await finished;
    });
    await once(child,'spawn');
    // Simulate the Windows OS query on both platforms. The only actual PID
    // that the helper receives is the private process created by this test.
    // Keep the event loop available to collect the child while the external
    // stopper waits for it to exit (a synchronous wait would leave a zombie).
    const invoke=promisify(execFile);
    const run=(port,changed)=>invoke(powershell,['-NoProfile','-NonInteractive','-Command',`
      $script:reads=0
      function Get-CimInstance {
        param($ClassName,$Filter)
        ++$script:reads
        [pscustomobject]@{ ProcessId=[int]$env:CAIBO_STOP_PID; ExecutablePath=$env:CAIBO_CORE_EXE;
          CreationDate=${changed?'$script:reads':'1'};
          CommandLine='core run --http-bind http://127.0.0.1:42321 --http-basic-user editor --http-basic-pass placeholder --enable-file-browser false "C:/test folder/originals"' }
      }
      ${windowsCoreStop}`],{encoding:'utf8',windowsHide:true,timeout:12000,env:{
        ...process.env,CAIBO_CORE_EXE:'C:/test folder/recorder.exe',CAIBO_CORE_DIRECTORY:'C:/test folder/originals',
        CAIBO_STOP_PID:String(child.pid),CAIBO_STOP_PORT:String(port),
      }});
    for(const [port,changed] of [[42322,false],[42321,true]]){
      await assert.rejects(run(port,changed),{code:2,stdout:''});
      process.kill(child.pid,0);
    }
    const stopped=await run(42321,false);
    assert.equal(stopped.stdout.trim(),'');
    await finished;
  });
