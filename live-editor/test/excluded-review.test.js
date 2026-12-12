import test from 'node:test';
import assert from 'node:assert/strict';
import { effectScope, nextTick, reactive } from 'vue';
import { useExcludedMessages } from '../src/use-excluded-messages.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

function review(t, ids, lookup) {
  const props = reactive({session: 'sample', ids, edits: {}});
  const scope = effectScope();
  t.after(() => scope.stop());
  t.mock.method(globalThis, 'fetch', async (url, {body, signal}) => {
    assert.equal(url, '/api/sessions/sample/excluded-messages');
    const rows = await lookup(JSON.parse(body).ids, signal);
    return Response.json({rows});
  });
  return {props, scope, ...scope.run(() => useExcludedMessages(props))};
}

test('已排除列表独立于撤销栈，逐页查看旧记录，恢复后补齐当页并自动回到有效页', async t => {
  const requests = [];
  const ids = Array.from({length: 101}, (_, i) => 'm' + i);
  const view = review(t, ids, batch => {
    requests.push(batch);
    return batch.map(id => ({id, type:'d', user:'昵称', text:'原文'})).reverse();
  });
  await settle();
  assert.equal(view.pages.value, 3);
  assert.equal(view.rows.value.length, 50);
  assert.equal(view.rows.value[0].id, 'm100');
  view.props.ids.splice(98, 1);
  await settle();
  assert.deepEqual(requests[1], ['m50']);
  assert.equal(view.rows.value[2].id, 'm97');
  view.props.edits = {m97: {user:'修改后的昵称', text:'已修改'}};
  assert.equal(view.rows.value[2].text, '已修改');
  assert.equal(requests.length, 2);
  view.page.value = 2;
  await settle();
  assert.equal(view.rows.value.at(-1).id, 'm0');
  view.props.ids.splice(0, 50);
  await settle();
  assert.equal(view.page.value, 1);
  assert.equal(view.rows.value.length, 50);
  assert.equal(view.rows.value.at(-1).id, 'm50');
});

test('旧请求晚到和关闭列表后不会覆盖新页面', async t => {
  const calls = [];
  const view = review(t, Array.from({length:51}, (_, i) => 'g'+i),
    (ids, signal) => new Promise(resolve => calls.push({signal, resolve})));
  view.props.ids = [...view.props.ids];
  await nextTick();
  assert.equal(calls.length, 1);
  view.page.value = 2;
  await nextTick();
  assert.equal(calls[0].signal.aborted, true);
  calls[1].resolve([{id:'g0', type:'gift', name:'花'}]);
  await settle();
  calls[0].resolve([]);
  await settle();
  assert.equal(view.rows.value[0].name, '花');
  view.page.value = 1;
  await nextTick();
  view.scope.stop();
  assert.equal(calls[2].signal.aborted, true);
  calls[2].resolve([]);
});

test('加载失败可以重试，单条原记录缺失仍保留可解除的排除项', async t => {
  let first = true;
  const view = review(t, ['missing','normal'], () => {
    if (first) {first = false; throw new Error('offline');}
    return [{id:'normal', type:'sc', text:'留言'}];
  });
  await settle();
  assert.equal(view.failed.value, true);
  assert.equal(view.rows.value.length, 0);
  view.reload();
  await settle();
  assert.equal(view.failed.value, false);
  assert.deepEqual(view.rows.value, [{id:'normal', type:'sc', text:'留言'}, {id:'missing', missing:true}]);
});
