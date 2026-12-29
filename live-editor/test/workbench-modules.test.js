import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope, nextTick, ref } from 'vue';
import { usePreparationControls } from '../src/use-preparation-controls.js';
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
