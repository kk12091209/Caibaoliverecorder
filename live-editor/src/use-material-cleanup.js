import { ui } from '../shared/ui-copy.js';
import { ref, computed, watch, nextTick } from 'vue';
import { api } from './api.js';
import { publicationCleanupDetails } from './bilibili-publication.js';

export function useMaterialCleanup({
  state, tell, closeContext, openCleanup, materialDeleteError, confirmTarget, modal, refresh, formatBytes
}) {
  const pendingCleanup = computed(() =>
    (state.value.pendingCleanup || []).map(item => ({
      ...item,
      task: state.value.deletions?.find(task => task.id === item.id),
    }))
  );
  const cleanupAfterPublication = computed(
    () => new Set(pendingCleanup.value.filter(item => item.waitingForPublication).map(item => item.id))
  );
  const cleanupPublicationDetails = computed(() =>
    publicationCleanupDetails(cleanupAfterPublication.value, state.value.autoPost?.jobs, state.value.quickPublish)
  );
  const batchCandidates = computed(() =>
    pendingCleanup.value.filter(item => !item.waitingForPublication && !item.invalidReceipt)
  );
  const storageCleanupRevision = computed(() =>
    JSON.stringify([state.value.pendingCleanup?.map(({ id }) => id) ?? [], state.value.retainedCleanup ?? []])
  );
  const requestedDeletions = new Map();
  function cleanupLabel(item) {
    const task = item.task;
    if (!task)
      return item.canKeep
        ? ui.workbench.有文件已保留
        : item.purge_error
          ? ui.workbench.等待重试
          : ui.workbench.等待清理;
    const count = task.total ? `（${task.completed}/${task.total}）` : '';
    return (
      {
        resources: ui.workbench.正在释放占用,
        checking: ui.workbench.正在核对文件,
        files: ui.workbench.正在清理文件,
        cache: ui.workbench.正在清理缓存,
        temporary: ui.workbench.正在清理临时文件,
        records: ui.workbench.正在清理记录,
        waiting: ui.workbench.等待占用释放随后自动重试,
      }[task.phase] + count
    );
  }
  async function notifyCleanupFinished(id, request, retained) {
    request.notifying = true;
    const result = await api('sessions/' + id + '/cleanup-result').catch(() => null);
    if (requestedDeletions.get(id) !== request) return;
    requestedDeletions.delete(id);
    const { title } = request;
    const message =
      result?.deferredFiles > 0
        ? ui.workbench.素材原盘待补清(title, result.deferredFiles)
        : result?.filesPreserved
          ? ui.workbench.已结束单条清理任务(title)
          : retained
            ? ui.workbench.清理结束已保留文件
            : result?.storageChanged
              ? ui.workbench.原存储位置已变化清理任务已结束
              : result
                ? ui.workbench.素材清理完成(title)
                : ui.workbench.清理任务已结束;
    tell(message, 'success');
  }
  function requestDelete(session) {
    closeContext();
    if (cleanupAfterPublication.value.has(session.id)) {
      void openCleanup();
      return;
    }
    materialDeleteError.value = '';
    confirmTarget.value = {
      id: session.id,
      title: session.title,
      created: session.created,
      duration: session.duration,
    };
    modal.value = 'delete-session';
  }
  async function deleteRecording(id) {
    // Only wait for acceptance; a disconnected page never cancels confirmed cleanup.
    return api(
      'sessions/' + id + '/delete',
      { confirmed: true, background: true },
      { signal: AbortSignal.timeout(15000) }
    );
  }
  const cleanupRequests = ref(new Set());
  const finishCleanupId = ref('');
  const cleanupBatchSize = ref(0);
  const stoppingDeferred = ref('');
  const reviewingRetained = ref(false);
  async function reviewRetainedFiles() {
    if (reviewingRetained.value) return;
    reviewingRetained.value = true;
    try {
      await api('storage/cleanup/review?usage=if-retained', {});
      await refresh();
    } catch (error) {
      tell(error.message);
    } finally {
      reviewingRetained.value = false;
    }
  }
  async function stopDeferredCleanup(session) {
    if (stoppingDeferred.value || !state.value.deferredCleanup?.groups.some(group => group.session === session))
      return;
    stoppingDeferred.value = session;
    try {
      const { stopped } = await api('sessions/' + encodeURIComponent(session) + '/stop-deferred-cleanup', {
        confirmed: true,
      });
      tell(stopped ? ui.workbench.已停止补清(stopped) : ui.workbench.这场已无待补清文件, 'success');
    } catch (error) {
      tell(error.message);
    } finally {
      await refresh();
      stoppingDeferred.value = '';
    }
  }
  async function cleanVisibleMaterials(event) {
    if (event.detail > 1 || cleanupBatchSize.value || cleanupRequests.value.size || !batchCandidates.value.length)
      return;
    const batch = batchCandidates.value;
    const ids = batch.map(item => item.id);
    cleanupBatchSize.value = ids.length;
    finishCleanupId.value = '';
    const tracked = batch.filter(item => requestedDeletions.delete(item.id));
    try {
      const result = await api('sessions/cleanup-batch', { ids, confirmed: true });
      const finished = new Set(result.results.filter(item => !item.pending).map(item => item.id));
      state.value.pendingCleanup = (state.value.pendingCleanup || []).filter(item => !finished.has(item.id));
      tell(ui.workbench.批量清理结果(result, formatBytes(result.freedBytes)), result.failed ? 'error' : 'success');
    } catch (error) {
      const pending = new Set(pendingCleanup.value.map(item => item.id));
      for (const { id, title } of tracked) if (pending.has(id)) requestedDeletions.set(id, { title });
      tell(error.message);
    } finally {
      cleanupBatchSize.value = 0;
      void refresh();
    }
  }
  const finishCleanupItem = computed(() =>
    batchCandidates.value.find(
      item => item.id === finishCleanupId.value && item.canFinishWithoutFiles === true && !item.task
    )
  );
  watch([modal, finishCleanupItem], ([view, item]) => {
    if (view !== 'settings' || !item) finishCleanupId.value = '';
  });
  function requestFinishCleanup(id) {
    finishCleanupId.value = id;
    void nextTick(() => document.getElementById('cancel-finish-cleanup-' + id)?.focus());
  }
  function cancelFinishCleanup() {
    const id = finishCleanupId.value;
    if (cleanupRequests.value.has(id)) return;
    finishCleanupId.value = '';
    void nextTick(() => document.getElementById('finish-cleanup-' + id)?.focus());
  }
  async function confirmFinishCleanup() {
    const item = finishCleanupItem.value;
    if (!item || modal.value !== 'settings' || cleanupRequests.value.has(item.id)) return;
    cleanupRequests.value.add(item.id);
    // A completion snapshot can arrive before the POST returns. This action owns its notice.
    const wasTracked = requestedDeletions.delete(item.id);
    try {
      await api('sessions/' + encodeURIComponent(item.id) + '/finish-cleanup', { confirmed: true });
      state.value.pendingCleanup = (state.value.pendingCleanup || []).filter(pending => pending.id !== item.id);
      finishCleanupId.value = '';
      tell(ui.workbench.已结束单条清理任务(item.title), 'success');
    } catch (error) {
      if (wasTracked && pendingCleanup.value.some(pending => pending.id === item.id))
        requestedDeletions.set(item.id, { title: item.title });
      tell(error.message);
    } finally {
      cleanupRequests.value.delete(item.id);
      void refresh();
    }
  }
  async function retryCleanup(item, keepRetained = false) {
    if (cleanupRequests.value.has(item.id)) return;
    cleanupRequests.value.add(item.id);
    try {
      await api('sessions/' + item.id + '/retry-cleanup', { keepRetained });
      requestedDeletions.set(item.id, { title: item.title });
      await refresh();
    } catch (error) {
      tell(error.message);
    } finally {
      cleanupRequests.value.delete(item.id);
    }
  }
  async function changePublicationCleanup(id, abandon = false) {
    const current = pendingCleanup.value.find(item => item.id === id && item.waitingForPublication);
    if (!current || (abandon && !current.publicationNeedsAttention) || cleanupRequests.value.has(id)) return;
    cleanupRequests.value.add(id);
    try {
      const options = { signal: AbortSignal.timeout(15000) };
      if (abandon) {
        const result = await api(
          'sessions/' + encodeURIComponent(id) + '/retry-cleanup',
          { abandonPublication: true, confirmed: true },
          options
        );
        tell(
          result.waitingForPublication
            ? ui.workbench.已安排投稿后清理
            : ui.workbench.已开始后台清理可继续操作其他素材,
          'success'
        );
      } else {
        const result = await api(
          'sessions/' + encodeURIComponent(id) + '/cancel-publication-cleanup',
          { confirmed: true },
          options
        );
        tell(result.cancelled ? ui.workbench.已撤回自动清理 : ui.workbench.自动清理状态已变化, 'success');
      }
    } catch (error) {
      tell(error.name === 'TimeoutError' ? ui.workbench.清理操作响应超时 : error.message);
    } finally {
      await refresh();
      cleanupRequests.value.delete(id);
    }
  }
  function checkDeletions(value) {
    for (const [id, request] of requestedDeletions) {
      if (
        !request.notifying &&
        !value.sessions.some(s => s.id === id) &&
        !value.pendingCleanup?.some(s => s.id === id) &&
        !value.deletions?.some(s => s.id === id)
      ) {
        void notifyCleanupFinished(
          id,
          request,
          value.retainedCleanup?.some(item => item.session === id)
        );
      }
    }
  }
  function trackDeletion({ id, title }) {
    requestedDeletions.set(id, { title });
  }
  return {
    pendingCleanup, cleanupAfterPublication, cleanupPublicationDetails, batchCandidates, storageCleanupRevision,
    cleanupLabel, requestDelete, deleteRecording, cleanupRequests, finishCleanupId, cleanupBatchSize,
    stoppingDeferred, reviewingRetained, reviewRetainedFiles, stopDeferredCleanup, cleanVisibleMaterials,
    finishCleanupItem, requestFinishCleanup, cancelFinishCleanup, confirmFinishCleanup, retryCleanup,
    changePublicationCleanup, checkDeletions, trackDeletion
  };
}
