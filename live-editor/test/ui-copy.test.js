import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {ui} from '../shared/ui-copy.js';
import {api} from '../src/api.js';
import {publicationCleanupDetails,publicationRetryLabel} from '../src/bilibili-publication.js';

async function sourceFiles(directory){
  const files=[];
  for(const entry of await fs.readdir(directory,{withFileTypes:true})){
    const file=new URL(entry.name+(entry.isDirectory()?'/':''),directory);
    if(entry.isDirectory())files.push(...await sourceFiles(file));
    else if(/\.(vue|js)$/.test(entry.name))files.push(file);
  }
  return files;
}

test('workbench copy is used and all direct references and section aliases resolve',async()=>{
  const used=new Set();
  function check(group,name,file){
    const value=ui[group]?.[name];
    const entries=value&&typeof value==='object'?Object.values(value):[value];
    assert.ok(entries.length&&entries.every(item=>typeof item==='function'||typeof item==='string'&&item.length>0),
      `Missing copy: ui.${group}.${name} in ${file.pathname}`);
    used.add(group+'.'+name);
  }
  for(const folder of ['src','shared','server']){
    for(const file of await sourceFiles(new URL('../'+folder+'/',import.meta.url))){
      const source=await fs.readFile(file,'utf8');
      for(const [,group,name] of source.matchAll(/\bui\.(\w+)\.([\p{L}\p{N}_]+)/gu))check(group,name,file);
      const alias=source.match(/\bconst copy\s*=\s*ui\.(\w+)\s*;/);
      if(alias)for(const [,name] of source.matchAll(/(?<![\w-])copy\.([\p{L}\p{N}_]+)/gu))check(alias[1],name,file);
    }
  }
  // Theme and storage dictionaries use dynamic keys. Check direct strings and formatters here.
  const unused=[];
  for(const [section,entries] of Object.entries(ui))for(const [name,value] of Object.entries(entries)){
    if(typeof value!=='object'&&!used.has(section+'.'+name))unused.push(section+'.'+name);
  }
  assert.deepEqual(unused,[]);
});

test('formatted copy preserves names, counters and all export summary fields',()=>{
  assert.equal(ui.workbench.选段导出摘要(3,'00:02:00','两份 MP4'),'3 个选段 · 总时长 00:02:00 · 每段生成两份 MP4');
  assert.equal(ui.workbench.弹幕操作标签('删除','<script>示例</script>'),'删除弹幕：<script>示例</script>');
  assert.equal(ui.lottery.中奖名单待补全(2,5),'名单待补全：2 / 5 人');
  assert.match(ui.messageEditor.编辑文本限制('昵称',200),/昵称不能为空，最多 200 个字符/);
});

test('仅结束单条素材清理任务说明文件保留、原盘重连和磁盘空间',()=>{
  assert.equal(ui.workbench.仅结束任务保留文件,'仅结束任务，保留文件');
  assert.equal(ui.workbench.确认结束这条清理任务('第 3 场'),'仅结束「第 3 场」的清理任务？');
  assert.match(ui.workbench.仅结束清理说明,/文件都会保留.*不会释放磁盘空间.*重新接回原磁盘.*不会再自动清理/s);
  assert.equal(ui.workbench.已结束单条清理任务('第 3 场'),'「第 3 场」的清理任务已结束，文件已保留。');
});

test('批量清理分别报告文件合计大小、保留项目、本次待补清与当前后台待办',()=>{
  const copy=ui.workbench;
  assert.equal(copy.清理这几条素材(3),'清理这 3 条素材');
  assert.equal(copy.正在清理几条素材(3),'正在清理 3 条素材…');
  assert.equal(copy.素材原盘待补清('测试素材',2),'「测试素材」已从清理列表收起，还有 2 个文件待补清。');
  assert.match(copy.批量清理范围说明,/能确认归属.*保留已导出的成片.*空闲时补清/);
  assert.equal(copy.批量清理结果({completed:2,pending:1,failed:1,deletedFiles:3,deferredFiles:4,retainedFiles:2},'8 KB'),
    '已收起 2 条素材，仍待处理 1 条（其中 1 条出错）。已删除 3 个文件，合计 8 KB。已保留 2 项。本次另有 4 个文件待补清。');
  assert.equal(copy.批量清理结果({completed:3,pending:0,failed:0,deletedFiles:0,deferredFiles:0},'0 字节'),
    '已收起 3 条素材，仍待处理 0 条。已删除 0 个文件，合计 0 字节。');
  assert.equal(copy.后台待补清(4),'还有 4 个文件待补清');
  assert.equal(copy.停止补清范围('第一场',2),'停止「第一场」的自动补清？当前还有 2 个文件。已开始的删除可能会完成，其余文件会保留。');
});

test('分 P 重试展示已传部分、倒计时及离线或让位状态', () => {
  const retry = {part:2, completedParts:1, attempt:2, maxAttempts:3, retryAt:31000, offline:false};
  assert.equal(publicationRetryLabel(retry,1000), 'P1 已上传，P2 30 秒后自动重试（第 2/3 次）');
  assert.equal(publicationRetryLabel(retry,30999), 'P1 已上传，P2 1 秒后自动重试（第 2/3 次）');
  assert.equal(publicationRetryLabel(retry,32000), 'P1 已上传，P2 等待自动重试（第 2/3 次）');
  assert.equal(publicationRetryLabel({...retry,offline:true},1000), 'P1 已上传，等待网络恢复后自动重试 P2（第 2/3 次）');
  assert.equal(publicationRetryLabel(retry,1000,{state:'paused'}), 'P1 已上传，等待录制保护结束后自动重试 P2（第 2/3 次）');
  assert.equal(publicationRetryLabel({...retry,part:1,completedParts:0},1000), 'P1 30 秒后自动重试（第 2/3 次）');
});

test('投稿后清理只显示本场仍未结束的自动和快速投稿阶段', () => {
  const waiting=new Set(['first','older']);
  const details=publicationCleanupDetails(waiting,[
    {session:'first',status:'uploading',retry:{part:2}},
    {session:'older',status:'exporting'},
    {session:'other',status:'uploading'},
  ],[
    {session:'first',status:'uncertain',error:'等待平台结果'},
    {session:'first',status:'submitted'},
    {session:'older',status:'cancelled'},
  ]);
  assert.deepEqual([...details.get('first')],['自动投稿 · 等待自动重试上传','快速发布 · '+ui.autoPost.结果待确认+' · 等待平台结果']);
  assert.deepEqual([...details.get('older')],['自动投稿 · '+ui.autoPost.正在导出]);
  assert.equal(details.has('other'),false);
});

test('local connection fallback and server error details remain visible',async t=>{
  t.mock.method(globalThis,'fetch',async()=>{throw new Error('transport detail');});
  await assert.rejects(api('state'),{message:ui.service.本地服务连接失败});
  globalThis.fetch=async()=>new Response(JSON.stringify({error:'磁盘空间不足：可用 2 GiB'}),{status:400});
  await assert.rejects(api('settings'),{message:'磁盘空间不足：可用 2 GiB'});
});

test('导出详情区分全部复用、部分复用、重新绘制和直接封装',()=>{
  const summary=ui.workbench.本次导出详情;
  assert.equal(summary({elapsedMs:72100,cacheRatio:.821,cleanCopy:true}),'本次用时 1 分 12 秒 · 弹幕画面复用 82% · 纯净版直接封装');
  assert.equal(summary({elapsedMs:1200,cacheRatio:7192/7200,renderedSeconds:8}),'本次用时 1 秒 · 弹幕画面复用 99.89% · 重画 8 秒');
  assert.equal(summary({elapsedMs:700,cacheRatio:1}),'本次用时不到 1 秒 · 弹幕画面全部复用');
  assert.doesNotMatch(summary({elapsedMs:2000,cacheRatio:null,cleanCopy:true}),/弹幕/);
  assert.match(summary({elapsedMs:2000,cacheRatio:0}),/未复用弹幕缓存/);
  assert.match(summary({elapsedMs:2000,cacheRatio:0,cacheMiss:'profile'}),/编码配置已变化/);
  assert.match(summary({elapsedMs:2000,cacheRatio:0,cacheMiss:'protected'}),/触发负载保护/);
  assert.match(summary({elapsedMs:2000,cacheRatio:0,cacheMiss:'empty'}),/没有可用的预处理片段/);
  assert.doesNotMatch(summary({elapsedMs:2000,cacheRatio:0,cacheMiss:'secret-user'}),/secret/);
  assert.doesNotMatch(summary({elapsedMs:2000,cacheRatio:1,cacheMiss:'profile'}),/编码配置/);
  assert.match(summary({elapsedMs:300000,assistedSeconds:960,cacheRatio:0}),/硬件与 CPU 协同编码/);
  assert.doesNotMatch(summary({elapsedMs:300000,assistedSeconds:0,cacheRatio:0}),/协同编码/);
});
