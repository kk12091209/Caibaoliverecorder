import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';

test('desktop backend loads with only the shared recording protocol alongside live-editor', async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'recorder-components-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const repo=fileURLToPath(new URL('../../',import.meta.url));
  const copy=async relative=>{
    const target=path.join(root,relative);
    await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.copyFile(path.join(repo,relative),target);
  };
  await copy('live-editor/package.json');
  await copy('shared/recording-policy.mjs');
  for(const dir of ['live-editor/server','live-editor/shared']){
    for(const name of await fs.readdir(path.join(repo,dir))){
      if(name.endsWith('.js')||name==='update-history-signatures.json')await copy(dir+'/'+name);
    }
  }
  const backend=await import(pathToFileURL(path.join(root,'live-editor/server/index.js')).href);
  assert.equal(typeof backend.createApp,'function');
});

test('source package retains recorder Runtime/Logs source and current CI while excluding private runtime files', {skip:process.platform!=='win32'}, t=>{
  const home=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0');
  return verifySourcePackage(t,path.join(home,'powershell.exe'),{PSModulePath:path.join(home,'Modules')});
});

// Opt into the same ZIP checks with a local PowerShell installation. This
// leaves the Windows PowerShell test above independent of the portable one.
if(process.platform!=='win32'&&process.env.CAIBO_TEST_PWSH){
  test('portable PowerShell verifies the source manifest and every archived file',t=>
    verifySourcePackage(t,process.env.CAIBO_TEST_PWSH,{POWERSHELL_TELEMETRY_OPTOUT:'1',POWERSHELL_UPDATECHECK:'Off'}));
}

async function verifySourcePackage(t,powershell,environment){
  const appRoot=fileURLToPath(new URL('../',import.meta.url));
  const projectRoot=path.dirname(appRoot);
  const tempRoot=await fs.mkdtemp(path.join(os.tmpdir(),'recorder-source-package-'));
  t.after(async()=>{
    assert.equal(path.dirname(tempRoot),path.resolve(os.tmpdir()));
    await fs.rm(tempRoot,{recursive:true,force:true});
  });
  const output=path.join(tempRoot,'source.zip');
  const policy=process.platform==='win32'?['-ExecutionPolicy','Bypass']:[];
  execFileSync(powershell,['-NoProfile','-NonInteractive',...policy,'-File',
    path.join(appRoot,'scripts','package-source.ps1'),'-ProjectRoot',projectRoot,'-AppRoot',appRoot,'-OutputFile',output],
  {windowsHide:true,encoding:'utf8',timeout:60000,
    env:{...process.env,...environment}});
  const manifest=JSON.parse(await fs.readFile(path.join(tempRoot,'source.manifest.json'),'utf8'));
  const included=new Set(manifest.files.map(file=>file.path));
  for(const required of [
    'Caibo.sln',
    'Caibo.Recorder/Caibo.Recorder.csproj',
    'Caibo.Recorder/Startup.cs',
    'Caibo.Recorder/DesktopConfig.cs',
    'BililiveRecorder.Cli/RecorderHost.props',
    'BililiveRecorder.Cli/Program.Standalone.cs',
    'live-editor/scripts/verify-desktop-core.mjs',
    'live-editor/installer/retired-recorder-dlls.txt',
    'live-editor/installer/retired-recorder-runtime.txt',
    'live-editor/scripts/verify-capture-package.mjs',
    'live-editor/scripts/build-live-index-sync.mjs',
    'live-editor/desktop-macos/LiveIndexSync.c',
    'live-editor/server/live-index-sync.js',
    'live-editor/server/bilibili-legacy-config.js',
    'live-editor/server/bili-capture-worker.js',
    'BililiveRecorder.Core/Api/Danmaku/DanmakuReconnectPolicy.cs',
    'BililiveRecorder.Core/Danmaku/ClockedDanmakuWriter.cs',
    'BililiveRecorder.Core/Recording/RecordingClockSampler.cs',
    'BililiveRecorder.Core/Room.Danmaku.cs',
    'test/BililiveRecorder.Core.UnitTests/Danmaku/DanmakuBurstTests.cs',
    'test/BililiveRecorder.Core.UnitTests/Danmaku/DanmakuConnectionTests.Handoff.cs',
    'test/BililiveRecorder.Core.UnitTests/Danmaku/DanmakuReconnectPolicyTests.cs',
    'test/BililiveRecorder.Core.UnitTests/Recording/RecordingChatHandoffTests.cs',
    'test/BililiveRecorder.Core.UnitTests/Recording/RecordingClockSamplerTests.cs',
    'test/BililiveRecorder.Web.Tests/RoomRecoveryTests.cs',
    'live-editor/server/recording-engines.js',
    'live-editor/server/recording-sessions.js',
    'live-editor/server/recording-origins.js',
    'live-editor/server/recorder-runtime.js',
    'live-editor/server/bilibili-config.js',
    'live-editor/server/bilibili-core.js',
    'live-editor/server/bilibili-events.js',
    'live-editor/server/bilibili-recorder.js',
    'live-editor/server/flv-normalizer.js',
    'live-editor/shared/bilibili-status.js',
    'live-editor/test/recording-engine-contract.test.js',
    'live-editor/test/core-config-upgrade.test.js',
    'live-editor/test/recorder-runtime-layout.test.js',
    'live-editor/test/recorder-upgrade-compatibility.test.js',
    'live-editor/server/bili-chat-sync.js',
    'live-editor/server/bili-media-clock.js',
    'live-editor/server/bili-clock-boundaries.js',
    'live-editor/server/bili-clock-continuity.js',
    'live-editor/server/bili-clock-recovery.js',
    'live-editor/server/bili-clock-samples.js',
    'live-editor/server/chat-index.js',
    'live-editor/server/encode-job.js',
    'live-editor/server/media-preview.js',
    'live-editor/server/media-process.js',
    'live-editor/server/render-layout.js',
    'live-editor/server/render-timeline.js',
    'live-editor/server/source-stream.js',
    'live-editor/server/dense-ass.js',
    'live-editor/server/cooperative-encoding.js',
    'live-editor/server/comment-patch.js',
    'live-editor/server/export-overlap.js',
    'live-editor/server/prepared-pair.js',
    'live-editor/scripts/ass-mask.patch',
    'live-editor/scripts/x264-mp4.patch',
    'live-editor/scripts/build-ass-renderer-macos.sh',
    'BililiveRecorder.Core/Scripting/Runtime/JintConsole.cs',
    'BililiveRecorder.Core/Scripting/Runtime/JintFetchSync.cs',
    'BililiveRecorder.Web/Models/Rest/Logs/WebApiLogEventSink.cs',
    '.github/workflows/editor.yml',
    'shared/recording-policy.mjs',
    'live-editor/shared/danmaku-style.js',
    'live-editor/shared/danmaku-tracks.js',
    'live-editor/server/danmaku-style-preview.js',
    'live-editor/src/components/DanmakuStyleSettings.vue',
    'live-editor/src/assets/danmaku-style-preview.webp'
  ])assert.ok(included.has(required),`missing corresponding source: ${required}`);
  assert.ok(manifest.submodules.some(module=>module.path==='test/data'));
  assert.ok(!manifest.submodules.some(module=>module.path==='webui/source'));
  assert.ok(![...included].some(file=>/^(BililiveRecorder\.WPF|webui)\//.test(file)));
  assert.ok(!manifest.excluded.some(file=>file.path.endsWith('.cs')),'tracked C# source must not be filtered as generated data');
  for(const file of manifest.files){
    const policyPath=file.path.replace(/^test\/data\//,'test/fixtures/');
    assert.ok(!/(^|\/)(data|\.tools|node_modules|bin|obj|dist|originals|chunks|archives|exports|\.git)(\/|$)|\.(?:sqlite|db|flv|exe|dll|log)$/i.test(policyPath),`private/build file: ${file.path}`);
    assert.ok(!policyPath.startsWith('live-editor/runtime/'));
  }
  assert.ok((await fs.stat(output)).size>0);
  // Imported historical source metadata must not collide with the new manifest.
  // Verify the actual ZIP, since the sidecar alone cannot detect duplicate names
  // or entries whose content was silently substituted while writing the archive.
  const verifyArchive = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip=[IO.Compression.ZipFile]::OpenRead($env:CAIBO_SOURCE_ZIP)
try {
  $names=@($zip.Entries | ForEach-Object { $_.FullName })
  if ($names.Count -ne @($names | Select-Object -Unique).Count) { throw 'Duplicate source ZIP entries.' }
  $manifest=Get-Content -LiteralPath $env:CAIBO_SOURCE_MANIFEST -Raw -Encoding UTF8 | ConvertFrom-Json
  foreach ($file in $manifest.files) {
    $entry=$zip.GetEntry($file.path)
    if (!$entry) { throw ('Missing ZIP source: '+$file.path) }
    $stream=$entry.Open(); $sha=[Security.Cryptography.SHA256]::Create()
    try { $actual=[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose(); $stream.Dispose() }
    if ($actual -ne $file.sha256 -or $entry.Length -ne $file.bytes) { throw ('Source ZIP hash mismatch: '+$file.path) }
  }
} finally { $zip.Dispose() }
`;
  execFileSync(powershell,['-NoProfile','-NonInteractive','-Command',verifyArchive],{
    windowsHide:true,encoding:'utf8',timeout:60000,
    env:{...process.env,...environment,CAIBO_SOURCE_ZIP:output,CAIBO_SOURCE_MANIFEST:path.join(tempRoot,'source.manifest.json')}
  });
}
