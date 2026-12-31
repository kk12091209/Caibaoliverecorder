import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { developmentContext, developmentTool } from './dev-context.js';

test('开发环境忽略正式 EDITOR_* 环境并隔离数据、导出与端口',()=>{
  const context=developmentContext({EDITOR_DATA:'production',EDITOR_PROJECT_ROOT:'production',EDITOR_PORT:'17860',RECORDER_PORT:'17861'});
  assert.equal(context.port,17960);assert.equal(context.recorderPort,0);assert.equal(context.bilibiliEngine,'caibo');assert.equal(context.uiPort,17962);
  assert.equal(path.basename(context.projectRoot),'development-app');assert.equal(context.data,path.join(context.projectRoot,'data'));
});
test('拒绝正式端口、重复端口与正式根目录',()=>{
  assert.throws(()=>developmentContext({DEV_EDITOR_PORT:'17860'}),/独立开发端口/);
  assert.throws(()=>developmentContext({CAIBO_BILIBILI_ENGINE:'legacy',DEV_RECORDER_PORT:'17960'}),/不能重复/);
  const context=developmentContext({});
  assert.throws(()=>developmentContext({DEV_PROJECT_ROOT:context.runtimeRoot}),/开发目录不能/);
});

test('独立 B 站进程使用自动端口，不再把旧运行库当作开发启动的前置条件',()=>{
  const env={CAIBO_BILIBILI_ENGINE:'caibo',RECORDER_PATH:'no-such-dir/BililiveRecorder.Cli',PATH:''};
  const context=developmentContext(env);
  assert.equal(context.recorderPort,0);
  assert.equal(context.bilibiliEngine,'caibo');
  assert.match(developmentTool(context,'recorder',env),/BililiveRecorder\.Cli/);
  assert.throws(()=>developmentTool(context,'ffmpeg',env),/FFmpeg/);
  assert.throws(()=>developmentTool(developmentContext({CAIBO_BILIBILI_ENGINE:'legacy'}),'recorder',env),/RECORDER_PATH/);
  assert.throws(()=>developmentContext({CAIBO_BILIBILI_ENGINE:'external.js'}),/CAIBO_BILIBILI_ENGINE/);
});
