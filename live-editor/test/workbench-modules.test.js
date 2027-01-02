import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope, nextTick, ref } from 'vue';
import { usePreparationControls } from '../src/use-preparation-controls.js';
import { useStudioDock } from '../src/use-studio-dock.js';
import { useTimeline } from '../src/use-timeline.js';

function workbench(t) {
  const scope = effectScope();
  const requests = [];
  t.mock.method(globalThis, 'fetch', (url, { signal }) => {
    const { promise, resolve } = Promise.withResolvers();
    requests.push({ url, signal, respond: body => resolve(Response.json(body)) });
    return promise;
  });
  t.after(() => scope.stop());
  return { scope, requests, selected: ref('first'), state: ref({ jobs: [] }), modal: ref(''),
    isDisposing: () => false, selectionVersion: () => 1, tell: assert.fail };
}

async function exportJobs(t, context) {
  globalThis.window = {};
  t.after(() => { delete globalThis.window; });
  const { useExportJobs } = await import('../src/use-export-jobs.js');
  return context.scope.run(() => useExportJobs(context));
}

test('reselecting the same recording ignores the old export history and its loading state', async t => {
  const context = workbench(t);
  let revision = 1;
  context.selectionVersion = () => revision;
  const jobs = await exportJobs(t, context);
  const pending = jobs.loadJobHistory();
  revision++;
  jobs.resetJobHistory();
  const current = jobs.loadJobHistory();
  context.requests[0].respond({ jobs: [{ id: 'old', session: 'first' }], next: 12 });
  await pending;
  assert.equal(jobs.loadingJobHistory.value, true);
  assert.equal(jobs.jobHistoryCursor.value, 0);
  context.requests[1].respond({ jobs: [{ id: 'new', session: 'first' }], next: 3 });
  await current;
  assert.deepEqual(jobs.myJobs.value.map(job => job.id), ['new']);
  assert.equal(jobs.jobHistoryCursor.value, 3);
  assert.equal(jobs.loadingJobHistory.value, false);
});

test('closing and reopening a deletion dialog never reuses a late confirmation token', async t => {
  const context = workbench(t);
  const jobs = await exportJobs(t, context);
  context.modal.value = 'delete-job';
  jobs.jobDeleteTarget.value = { id: 'job' };
  const earlier = jobs.loadJobDeletePreview();
  jobs.resetJobPreview();
  jobs.jobDeleteTarget.value = { id: 'job' };
  const later = jobs.loadJobDeletePreview();
  context.requests[1].respond({ id: 'job', token: 'current', files: [] });
  await later;
  context.requests[0].respond({ id: 'job', token: 'stale', files: [] });
  await earlier;
  assert.equal(jobs.jobDeletePreview.value.token, 'current');
});

test('timeline cancels switched or disposed requests even if transport still returns data', async t => {
  const context = workbench(t);
  globalThis.document = { hidden: false };
  t.after(() => { delete globalThis.document; });
  const timeline = context.scope.run(() => useTimeline({
    ...context, position: ref(0), duration: ref(180), selectionReady: ref(true),
  }));
  const first = timeline.loadSignals();
  context.selected.value = 'second';
  await nextTick();
  const [old, current] = context.requests;
  assert.equal(old.signal.aborted, true);
  assert.match(current.url, /second\/signals/);
  old.respond({ stale: true });
  await first;
  assert.equal(timeline.signals.value, null);
  assert.equal(timeline.signalsLoading.value, true);
  timeline.disposeTimeline();
  assert.equal(current.signal.aborted, true);
  current.respond({ stale: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timeline.signals.value, null);
  assert.equal(timeline.signalsLoading.value, false);
});

test('cache and account alerts wait for interactions and never cover each other', t => {
  const context = workbench(t);
  const canPrompt = ref(false);
  context.state.value.preparation = { cache: { warningDue: true, warningCycle: 3, warningGiB: 10 } };
  context.state.value.credentialWarnings = [{ platform: 'bilibili', generation: 1 }];
  const controls = context.scope.run(() => usePreparationControls({ ...context, canPrompt }));
  const visible = () => [controls.cacheWarningVisible.value, controls.cookieWarningVisible.value];
  assert.deepEqual(visible(), [false, false]);
  canPrompt.value = true;
  assert.deepEqual(visible(), [true, false]);
  context.state.value.preparation.cache.warningDue = false;
  assert.deepEqual(visible(), [false, true]);
});


test('studio library opens one list, toggles closed and stays closed across state updates', async t => {
  const context = workbench(t);
  const mode = ref('normal'), editorScroll = ref({ scrollTop: 156 });
  context.selected.value = '';
  context.state.value = { sessions: [] };
  let focused = false;
  globalThis.document = { querySelector: () => ({ focus() { focused = true; } }) };
  t.after(() => { delete globalThis.document; });
  const dock = context.scope.run(() => useStudioDock({
    ...context, mode, editorScroll, bottomTab: ref('clips'), closeContext() {}
  }));
  context.state.value = { sessions: [] };
  await nextTick();
  assert.equal(dock.pane.value, '');
  dock.toggleLibrary('rooms');
  assert.equal(dock.pane.value, 'rooms');
  dock.toggleLibrary('materials');
  assert.equal(dock.pane.value, 'materials');
  dock.toggleLibrary('materials');
  assert.ok(focused);
  context.state.value = { sessions: [{ id: 'new' }] };
  await nextTick();
  assert.equal(dock.pane.value, '');
  assert.equal(editorScroll.value.scrollTop, 156);
  dock.toggleLibrary('materials');
  context.selected.value = 'new';
  assert.equal(dock.pane.value, '');
  assert.equal(editorScroll.value.scrollTop, 0);
  dock.toggleLibrary('rooms');
  mode.value = 'full';
  assert.equal(dock.pane.value, '');
  mode.value = 'normal';
  assert.equal(dock.pane.value, 'rooms');
  assert.equal(context.selected.value, 'new');
  context.selected.value = '';
  assert.equal(dock.pane.value, '');
});

test('loading saved recordings leaves the library collapsed and unavailable shortcuts find the right monitor', async t => {
  const context = workbench(t), mode = ref('normal');
  context.selected.value = '';
  context.state.value = { sessions: [] };
  const focused = [];
  globalThis.document = { querySelectorAll: () => ['douyin:7','bilibili:7'].map(anchorKey => ({
    dataset: {anchorKey}, querySelector: () => ({ focus: () => focused.push(anchorKey) }), scrollIntoView() {}
  })) };
  t.after(() => { delete globalThis.document; });
  const dock = context.scope.run(() => useStudioDock({
    ...context, mode, editorScroll: ref(null), bottomTab: ref('clips'), closeContext() {},
    choose: id => { context.selected.value = id; }
  }));
  context.state.value = { sessions: [{ id: 'second' }] };
  await nextTick();
  assert.equal(dock.pane.value, '');
  await dock.openRoom({ key:'bilibili:7' });
  assert.equal(dock.pane.value, 'rooms');
  assert.deepEqual(focused, ['bilibili:7']);
  await dock.openRoom({ key:'douyin:7' }, { id: 'second' });
  assert.equal(context.selected.value, 'second');
  assert.equal(dock.pane.value, '');
});

test('hover bridges the rail gap, click pins, and later pointer events cannot reopen the library while editing', t => {
  const context = workbench(t), mode = ref('normal');
  context.selected.value = '';
  context.state.value = { sessions: [] };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.document = { querySelector: () => null };
  t.after(() => { delete globalThis.document; });
  const dock = context.scope.run(() => useStudioDock({
    ...context, mode, editorScroll: ref(null), bottomTab: ref('clips'), closeContext() {}
  }));
  const mouse = {pointerType:'mouse',buttons:0};
  const tick = ms => t.mock.timers.tick(ms);
  dock.previewLibrary('rooms', {pointerType:'touch'});
  dock.previewLibrary('materials', {...mouse, buttons:1});
  tick(300);
  assert.equal(dock.pane.value,'');
  dock.previewLibrary('rooms', mouse);
  tick(35);
  dock.leaveLibrary(mouse);
  dock.previewLibrary('materials', mouse);
  tick(60);
  assert.equal(dock.pane.value,'');
  tick(60);
  assert.equal(dock.pane.value,'materials');
  dock.leaveLibrary(mouse);
  tick(80);
  dock.cancelHover();
  tick(300);
  assert.equal(dock.pane.value,'materials');
  dock.leaveLibrary(mouse);
  tick(200);
  assert.equal(dock.pane.value,'');
  dock.previewLibrary('rooms', mouse);
  tick(120);
  dock.leaveLibrary(mouse);
  dock.previewLibrary('materials', mouse);
  assert.equal(dock.pane.value,'materials');
  dock.toggleLibrary('materials');
  dock.leaveLibrary(mouse);
  dock.previewLibrary('rooms', mouse);
  tick(400);
  assert.equal(dock.pane.value,'materials');
  assert.equal(dock.pinned.value,'materials');
  dock.toggleLibrary('materials');
  dock.previewLibrary('rooms', mouse);
  context.selected.value = 'editing';
  tick(200);
  dock.previewLibrary('materials', mouse);
  tick(200);
  assert.equal(dock.pane.value,'');
  dock.toggleLibrary('rooms');
  assert.equal(dock.pane.value,'rooms');
});

test('two-minute navigation moves the view without seeking, and whole view cannot be panned', t => {
  const context = workbench(t), duration = ref(3600), position = ref(300.04);
  const timeline = context.scope.run(() => useTimeline({
    ...context, duration, position, selectionReady: ref(false), canPreview: ref(true), scrubbing: ref(false)
  }));
  t.after(() => timeline.disposeTimeline());
  timeline.panTimeline(20);
  assert.equal(timeline.timelineWindow.value,null);
  timeline.focusTimeline();
  assert.deepEqual(timeline.viewport.value,{from:position.value-60,to:position.value+60});
  timeline.panTimeline(2519.5);
  assert.deepEqual(timeline.viewport.value,{from:2519.5,to:2639.5});
  assert.equal(position.value,300.04);
  assert.equal(timeline.timelineAutoFollow.value,false);
  timeline.panTimeline(3601);
  assert.deepEqual(timeline.viewport.value,{from:3480,to:3600});
  duration.value = 3660;
  assert.deepEqual(timeline.viewport.value,{from:3480,to:3600});
  timeline.setTimelineWindow(null);
  duration.value = 120;
  timeline.focusTimeline();
  assert.equal(timeline.timelineWindow.value,null);
});
