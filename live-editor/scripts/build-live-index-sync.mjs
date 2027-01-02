import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {promisify} from 'node:util';
import {projectRoot} from './build-swift-helper.mjs';

if(process.platform!=='darwin')throw new Error('录制索引同步组件仅适用于 macOS。');
const run=promisify(execFile);
const target=path.resolve(process.argv[2]||path.join(projectRoot,'.tools/runtime/resources/live-index-sync.node'));
const include=path.resolve(process.execPath,'../../include/node');
await fs.access(path.join(include,'node_api.h'));
await fs.mkdir(path.dirname(target),{recursive:true});
const dir=await fs.mkdtemp(path.join(path.dirname(target),'.index-build-'));
try{
  const binary=path.join(dir,'live-index-sync.node');
  await run('xcrun',['clang','-std=c11','-D_DARWIN_C_SOURCE','-arch',process.arch==='arm64'?'arm64':'x86_64',
    '-mmacosx-version-min=14.0','-bundle','-undefined','dynamic_lookup','-fvisibility=hidden','-O2',
    '-Wall','-Wextra','-Werror','-I',include,path.join(projectRoot,'live-editor/desktop-macos/LiveIndexSync.c'),
    '-o',binary],{timeout:60000});
  await run('/usr/bin/codesign',['--force','--sign','-','--identifier','io.github.kk12091209.caibo.index',binary],{timeout:30000});
  const native=createRequire(import.meta.url)(binary);
  if(typeof native.fence!=='function'||typeof native.stage!=='function')throw new Error('录制索引同步组件校验失败。');
  await fs.rename(binary,target);
  console.log('录制索引同步组件已生成',target);
}finally{await fs.rm(dir,{recursive:true,force:true});}
