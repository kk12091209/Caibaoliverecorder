import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const digest=data=>createHash('sha256').update(data).digest('hex');

test('Windows 升级只移除有旧清单凭据的未改动旧核心库', {skip:process.platform!=='win32'}, t=>{
  const dir=mkdtempSync(join(tmpdir(),'caibo-engine-upgrade-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const installer=fileURLToPath(new URL('../installer/',import.meta.url));
  const helper=join(dir,'upgrade.exe');
  execFileSync(join(process.env.WINDIR,'Microsoft.NET','Framework64','v4.0.30319','csc.exe'),[
    '/nologo','/target:exe','/codepage:65001','/reference:System.Runtime.Serialization.dll','/out:'+helper,
    '/resource:'+join(installer,'retired-recorder-runtime.txt')+',RetiredRecorderRuntime',
    '/resource:'+join(installer,'retired-recorder-dlls.txt')+',RetiredRecorderDlls', join(installer,'UpgradeAssets.cs')
  ]);
  const root=join(dir,'app');
  const ui='程序组件/live-editor/dist/', core='程序组件/runtime/recorder/';
  const put=(path,data)=>{
    const file=join(root,path);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,data);
    return {path,bytes:Buffer.byteLength(data),sha256:digest(data)};
  };
  const manifest=files=>put('程序组件/release-manifest.json',JSON.stringify({
    layoutVersion:2,architecture:'win-x64',componentDirectory:'程序组件',files
  })).sha256;
  mkdirSync(join(root,ui,'assets'),{recursive:true});
  const next=[put(ui+'index.html','index'),put(ui+'asset-manifest.json','{}')];
  for(const name of ['Cli.exe','Cli.deps.json','Cli.dll','Core.dll','Flv.dll']){
    next.push(put(core+'BililiveRecorder.'+name,'current'));
  }
  const obsolete=put(core+'BililiveRecorder.Web.dll','original');
  const modified=put(core+'AngleSharp.dll','original');
  const linked=put(core+'GraphQL.dll','original');
  const user=put(core+'user-plugin.dll','custom');
  const retained=put(core+'System.Reactive.dll','kept');
  const unlisted=put(core+'NUglify.dll','unlisted');
  linkSync(join(root,linked.path),join(dir,'external-link.dll'));
  manifest([...next,obsolete,modified,linked,user,retained]);
  const plan=join(dir,'plan.json');
  execFileSync(helper,['capture',root,plan]);
  const planHash=digest(readFileSync(plan));
  const newHash=manifest([...next,retained]);
  put(modified.path,'modified');
  const apply=()=>execFileSync(helper,['apply',root,plan,planHash,newHash],{stdio:'pipe'});
  put(core+'BililiveRecorder.Cli.dll','incomplete');
  assert.throws(apply);
  assert.ok(existsSync(join(root,obsolete.path)));
  put(core+'BililiveRecorder.Cli.dll','current');
  apply();
  assert.ok(!existsSync(join(root,obsolete.path)));
  for(const file of [modified,linked,user,retained,unlisted]){
    assert.ok(existsSync(join(root,file.path)),file.path);
  }

  // A real 0.5.1 host can only be retired after the replacement worker
  // and packaged Node have both been verified. Never delete by extension.
  const runtime=put(core+'System.Private.CoreLib.dll','previous');
  const config=put(core+'BililiveRecorder.Cli.runtimeconfig.json','previous');
  const altered=put(core+'createdump.exe','original-tool');
  manifest([...next,runtime,config,altered,user,linked]);
  const second=join(dir,'handover.json');
  execFileSync(helper,['capture',root,second]);
  const receipt=digest(readFileSync(second));
  const server='程序组件/live-editor/server/';
  const worker=server+'bili-capture-worker.js';
  const capture=[...next.slice(0,2),put('程序组件/live-editor/package.json','{}'),put('程序组件/runtime/node/node.exe','node'),
    ...['index','bili-capture-worker','bili-capture-client','bili-capture-host','bili-capture-channel','bilibili-legacy-config'].map(k=>put(server+k+'.js','shipped'))];
  const independent=manifest(capture);
  const handover=()=>execFileSync(helper,['apply',root,second,receipt,independent],{stdio:'pipe'});
  put(worker,'damaged');
  assert.throws(handover);
  assert.ok(existsSync(join(root,runtime.path)));
  put(worker,'shipped');
  put(altered.path,'modified-tool');
  handover();
  for(const file of [runtime,config,...next.slice(2)]) assert.ok(!existsSync(join(root,file.path)),file.path);
  for(const file of [altered,linked,user,retained,unlisted]) assert.ok(existsSync(join(root,file.path)),file.path);
});
