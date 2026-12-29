import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {verifyDesktopCore} from '../scripts/verify-desktop-core.mjs';

test('桌面发布拒绝旧版核心、残留 DLL 和错误架构', t => {
  const dir=mkdtempSync(join(tmpdir(),'caibo-core-manifest-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const put=(name,body='fixture')=>writeFileSync(join(dir,name),body);
  for(const name of ['BililiveRecorder.Cli.exe','BililiveRecorder.Cli.runtimeconfig.json',
    'BililiveRecorder.Cli.dll','BililiveRecorder.Core.dll','BililiveRecorder.Flv.dll']) put(name);
  const manifest=libraries=>put('BililiveRecorder.Cli.deps.json',JSON.stringify({
    runtimeTarget:{name:'.NETCoreApp,Version=v8.0/win-x64'},libraries
  }));
  manifest({'BililiveRecorder.Core/1.0':{}});
  verifyDesktopCore(dir,'win-x64');
  assert.throws(()=>verifyDesktopCore(dir,'osx-arm64'),/平台/);
  manifest({'GraphQL.Server.Core/5.2.1':{}});
  assert.throws(()=>verifyDesktopCore(dir,'win-x64'),/GraphQL/);
  manifest({'BililiveRecorder.Core/1.0':{}});
  put('System.Reactive.Linq.dll');
  assert.throws(()=>verifyDesktopCore(dir,'win-x64'),/System.Reactive/);
});
