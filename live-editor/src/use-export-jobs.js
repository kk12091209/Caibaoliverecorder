import { ui } from '../shared/ui-copy.js';
import { ref, shallowRef, computed, watch, nextTick } from 'vue';
import { pickExportFolder } from './desktop.js';
import { api } from './api.js';
import { publicationStatus } from './bilibili-publication.js';

export function useExportJobs({
  state, modal, selected, modalBusy, closeContext, tell, refresh, selectionVersion, date, bottomTab,
  isDisposing
}) {
  const jobMenu = ref(null),
    jobDeleteTarget = ref(null),
    jobDeletePreview = shallowRef(null),
    jobPreviewLoading = ref(false),
    jobDeleteError = ref('');
  const quickPublishTarget = ref(null);
  const jobDeleteRecordOnly = ref(false),
    abandonSave = ref(false);
  const retrySaveTarget = ref(null),
    retrySaveDirectory = ref(''),
    retrySaveError = ref(''),
    retrySavingIds = ref([]),
    jobRetryErrors = ref({});
  const jobMenuTarget = computed(() => visibleJobs.value.find(job => job.id === jobMenu.value?.id));
  const retrySaveJob = computed(() => state.value.jobs.find(job => job.id === retrySaveTarget.value?.id));
  const retrySaveBlock = computed(() => retrySaveReason(retrySaveJob.value));
  const retrySaveCategory = computed(() => (retrySaveTarget.value?.scope === 'full' ? '完整素材' : '导出片段'));
  const jobDeleteBlock = computed(() => {
    if (modal.value !== 'delete-job') return '';
    const job = visibleJobs.value.find(job => job.id === jobDeleteTarget.value?.id) || jobDeleteTarget.value;
    if (abandonSave.value) return job?.status === 'save_failed' ? '' : ui.workbench.该任务当前不需要重试保存;
    const blocked = jobRemovalBlock(job);
    if (blocked) return blocked;
    if (jobDeleteRecordOnly.value) return '';
    if (jobPreviewLoading.value) return ui.workbench.正在核对导出文件;
    if (!jobDeletePreview.value) return ui.workbench.请先核对该任务对应的导出文件;
    return jobDeletePreview.value.blocked ? jobDeletePreview.value.reason || ui.workbench.该任务暂时无法删除 : '';
  });
  const jobHistory = ref([]),
    jobHistoryCursor = ref(0),
    loadingJobHistory = ref(false);
  const visibleJobs = computed(() => {
    const seen = new Set(state.value.jobs.map(job => job.id));
    return [...state.value.jobs, ...jobHistory.value.filter(job => !seen.has(job.id))];
  });
  const myJobs = computed(() =>
    visibleJobs.value
      .filter(job => job.session === selected.value)
      .sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')))
  );
  const autoPostJobs = computed(() =>
    selected.value ? (state.value.autoPost?.jobs || []).filter(job => job.session === selected.value) : []
  );
  const retryClock = ref(Date.now());
  watch(
    () => autoPostJobs.value.some(job => job.retry && !job.retry.offline && job.transfer?.state !== 'paused'),
    (counting, _, onCleanup) => {
      if (!counting) return;
      retryClock.value = Date.now();
      const timer = setInterval(() => {
        retryClock.value = Date.now();
      }, 1000);
      onCleanup(() => clearInterval(timer));
    },
    { immediate: true }
  );
  const retryAutoPostIds = ref([]);
  const quickPublications = computed(
    () => new Map((state.value.quickPublish || []).map(posting => [posting.exportJobId, posting]))
  );

  function canQuickPublish(job) {
    return (
      state.value.autoPost?.cookieConfigured === true &&
      job?.status === 'done' &&
      job.autoPostExport !== true &&
      !!(job.file || job.danmaku_file)
    );
  }
  async function openQuickPublish(job) {
    if (!canQuickPublish(job) || modal.value || modalBusy.value) return;
    closeContext();
    quickPublishTarget.value = job.id;
    modal.value = 'quick-publish';
    await nextTick();
    document.querySelector('.modal .close-modal')?.focus({ preventScroll: true });
  }
  async function copyPublicationDiagnostic(job) {
    const summary = [
      `房间 ${job.room || '未知'}`,
      `录像 ${job.session}`,
      job.exportJob && `导出 ${job.exportJob}`,
      publicationStatus(job.stage || job.status),
      job.error,
      job.bvid || job.aid,
    ]
      .filter(Boolean)
      .join('\n');
    try {
      await navigator.clipboard.writeText(summary);
      tell('已复制投稿诊断', 'success');
    } catch {
      tell('暂时无法写入剪贴板，请在运行日志中查看投稿诊断。');
    }
  }
  async function retryAutoPost(job) {
    if (retryAutoPostIds.value.includes(job.session)) return;
    retryAutoPostIds.value.push(job.session);
    try {
      await api(`auto-post/${encodeURIComponent(job.session)}/retry`, {});
      await refresh();
    } catch (error) {
      tell(error.message);
    } finally {
      retryAutoPostIds.value = retryAutoPostIds.value.filter(id => id !== job.session);
    }
  }
  async function loadJobHistory() {
    const id = selected.value,
      version = selectionVersion();
    if (!id || loadingJobHistory.value) return;
    loadingJobHistory.value = true;
    try {
      const result = await api(`sessions/${id}/export-history?before=${jobHistoryCursor.value}`);
      if (selected.value !== id || version !== selectionVersion()) return;
      jobHistory.value.push(...result.jobs);
      jobHistoryCursor.value = result.next;
    } catch (error) {
      if (selected.value === id && version === selectionVersion()) tell(error.message);
    } finally {
      if (selected.value === id && version === selectionVersion()) loadingJobHistory.value = false;
    }
  }
  function resetJobHistory() {
    jobHistory.value = [];
    jobHistoryCursor.value = 0;
    loadingJobHistory.value = false;
  }
  let jobPreviewRequest = 0;
  const cancellingJobIds = ref([]);
  const retryExportIds = ref([]);
  async function abandonExport(job) {
    closeContext();
    jobDeleteTarget.value = { ...job };
    jobDeletePreview.value = null;
    jobDeleteError.value = '';
    jobDeleteRecordOnly.value = true;
    abandonSave.value = true;
    modal.value = 'delete-job';
    await nextTick();
    document.querySelector('.job-delete-cancel')?.focus();
  }
  async function retryExportJob(job) {
    if (!job?.canRetryExport || retryExportIds.value.includes(job.id)) return;
    closeContext();
    retryExportIds.value.push(job.id);
    try {
      const result = await api(`jobs/${encodeURIComponent(job.id)}/retry`, {});
      tell(
        result.status === 'save_failed'
          ? ui.workbench.成片已暂存重试保存无需重新编码
          : result.status === 'done'
            ? ui.workbench.导出完成
            : result.checkpointMissing
              ? ui.workbench.导出断点缺失
              : ui.workbench.导出重试已安排,
        'success'
      );
      await refresh();
    } catch (error) {
      tell(error.message);
    } finally {
      retryExportIds.value = retryExportIds.value.filter(id => id !== job.id);
    }
  }
  function jobCancellationBlock(job) {
    return !job
      ? ui.workbench.任务不存在
      : cancellingJobIds.value.includes(job.id) || job.status === 'cancelling'
        ? ui.workbench.正在取消请稍候
        : job.status === 'saving'
          ? ui.workbench.成片正在保存完成后可删除
          : !['queued', 'running', 'finalizing'].includes(job.status)
            ? ui.workbench.该任务当前无法取消
            : '';
  }
  async function cancelJob(job) {
    const reason = jobCancellationBlock(job);
    if (reason) {
      tell(reason);
      return;
    }
    closeContext();
    cancellingJobIds.value = [...cancellingJobIds.value, job.id];
    try {
      await api('jobs/' + encodeURIComponent(job.id) + '/cancel', {});
      tell(ui.workbench.导出已取消原始素材和已完成缓存保留, 'success');
      await refresh();
    } catch (error) {
      tell(error.message);
    } finally {
      cancellingJobIds.value = cancellingJobIds.value.filter(id => id !== job.id);
    }
  }
  function jobRemovalBlock(job) {
    return !job
      ? ui.workbench.该导出任务已不存在
      : job.status === 'save_failed'
        ? ui.workbench.未保存成片禁止删除
        : ['queued', 'running', 'finalizing', 'saving', 'cancelling'].includes(job.status) ||
            retrySavingIds.value.includes(job.id)
          ? ui.workbench.导出进行中禁止删除
          : !['done', 'failed', 'cancelled', 'canceled'].includes(job.status)
            ? ui.workbench.该任务暂时无法删除
            : '';
  }
  function jobStatusText(job) {
    return (
      {
        queued: ui.workbench.等待导出,
        running: ui.workbench.正在导出,
        finalizing: ui.workbench.正在整理成片,
        saving: ui.workbench.正在保存,
        cancelling: ui.workbench.正在取消,
        interrupted: ui.workbench.待恢复,
        save_failed: ui.workbench.保存失败编码已完成,
        done: ui.workbench.导出完成,
        failed: ui.workbench.导出失败,
        cancelled: ui.workbench.已取消,
        canceled: ui.workbench.已取消,
      }[job.status] || job.status
    );
  }
  function jobDescription(job) {
    return (
      (job.scope === 'full'
        ? ui.workbench.完整素材
        : job.clipCount > 1
          ? ui.workbench.选段序号(job.clipIndex, job.clipCount)
          : ui.workbench.选段) +
      ' · ' +
      ({ clean: ui.workbench.纯净版, danmaku: ui.workbench.弹幕版, dual: ui.workbench.纯净弹幕双文件 }[job.mode] ||
        ui.workbench.视频) +
      ' · ' +
      date(job.created)
    );
  }
  function focusJob(id) {
    bottomTab.value = 'jobs';
    void nextTick(() => {
      const row = Array.from(document.querySelectorAll('.job-row')).find(
        element => element.dataset.jobId === String(id)
      );
      (row || document.querySelector('.jobs-panel'))?.focus({ preventScroll: true });
    });
  }
  function retrySaveReason(job) {
    return !job
      ? ui.workbench.该导出任务已不存在
      : retrySavingIds.value.includes(job.id) || job.status === 'saving'
        ? ui.workbench.正在提交或保存请稍候
        : job.status !== 'save_failed'
          ? ui.workbench.该任务当前不需要重试保存
          : job.canRetrySave !== true
            ? ui.workbench.暂存成片暂不可用无法重试保存
            : '';
  }
  async function openRetrySave(job) {
    const blocked = retrySaveReason(job);
    if (blocked) {
      tell(blocked);
      return;
    }
    closeContext();
    retrySaveTarget.value = { id: job.id, scope: job.scope, description: jobDescription(job) };
    retrySaveDirectory.value = job.exportDirectory || '';
    retrySaveError.value = '';
    modal.value = 'retry-save';
    await nextTick();
    document.querySelector('.retry-save-directory')?.focus();
  }
  async function browseRetryFolder() {
    if (modalBusy.value) return;
    const id = retrySaveTarget.value?.id;
    modalBusy.value = true;
    try {
      const value = await pickExportFolder(retrySaveDirectory.value);
      if (value && modal.value === 'retry-save' && retrySaveTarget.value?.id === id)
        retrySaveDirectory.value = value;
    } catch (e) {
      retrySaveError.value = e.message;
    } finally {
      modalBusy.value = false;
    }
  }
  async function retryJobSave(job, changeDirectory = false) {
    const id = job?.id,
      current = state.value.jobs.find(item => item.id === id),
      blocked = retrySaveReason(current);
    if (blocked) {
      if (changeDirectory) retrySaveError.value = blocked;
      else tell(blocked);
      return;
    }
    if (changeDirectory && (modal.value !== 'retry-save' || retrySaveTarget.value?.id !== id || modalBusy.value))
      return;
    const directory = retrySaveDirectory.value.trim();
    if (changeDirectory && !directory) {
      retrySaveError.value = ui.workbench.请填写完整的保存文件夹路径;
      return;
    }
    retrySavingIds.value.push(id);
    delete jobRetryErrors.value[id];
    if (changeDirectory) {
      modalBusy.value = true;
      retrySaveError.value = '';
    }
    try {
      await api(`jobs/${encodeURIComponent(id)}/retry-save`, changeDirectory ? { exportDirectory: directory } : {});
      if (isDisposing()) return;
      const latest = state.value.jobs.find(item => item.id === id);
      if (latest?.status === 'save_failed') {
        latest.status = 'saving';
        latest.canRetrySave = false;
        latest.error = '';
      }
      if (changeDirectory && modal.value === 'retry-save' && retrySaveTarget.value?.id === id) {
        modal.value = '';
        retrySaveTarget.value = null;
        void nextTick(() => focusJob(id));
      }
      tell(ui.workbench.已开始重试保存复用已编码的成片, 'success');
      await refresh();
    } catch (e) {
      if (isDisposing()) return;
      jobRetryErrors.value[id] = e.message;
      if (changeDirectory && modal.value === 'retry-save' && retrySaveTarget.value?.id === id)
        retrySaveError.value = e.message;
      else tell(e.message);
      await refresh();
    } finally {
      retrySavingIds.value = retrySavingIds.value.filter(value => value !== id);
      if (changeDirectory) modalBusy.value = false;
    }
  }
  async function showJobContext(event, job) {
    if (modal.value || modalBusy.value) return;
    closeContext();
    const rect = event.currentTarget.getBoundingClientRect(),
      keyboard = event.type === 'keydown';
    jobMenu.value = {
      id: job.id,
      x: Math.max(8, keyboard ? rect.left + 24 : event.clientX),
      y: Math.max(8, keyboard ? rect.bottom : event.clientY),
    };
    await nextTick();
    if (jobMenu.value?.id !== job.id) return;
    const menu = document.querySelector('.job-context');
    if (!menu) return;
    const bounds = menu.getBoundingClientRect();
    jobMenu.value.x = Math.max(8, Math.min(jobMenu.value.x, window.innerWidth - bounds.width - 8));
    jobMenu.value.y = Math.max(8, Math.min(jobMenu.value.y, window.innerHeight - bounds.height - 8));
    (menu.querySelector('button:not(:disabled)') || menu).focus({ preventScroll: true });
  }
  async function loadJobDeletePreview(clearError = true) {
    if (modal.value !== 'delete-job' || !jobDeleteTarget.value) return;
    const id = jobDeleteTarget.value.id,
      request = ++jobPreviewRequest;
    jobPreviewLoading.value = true;
    if (clearError) jobDeleteError.value = '';
    try {
      const result = await api(`jobs/${encodeURIComponent(id)}/delete-preview`);
      if (
        request !== jobPreviewRequest ||
        modal.value !== 'delete-job' ||
        jobDeleteTarget.value?.id !== id ||
        isDisposing()
      )
        return;
      if (
        result.id !== id ||
        !Array.isArray(result.files) ||
        (!result.blocked && (typeof result.token !== 'string' || !result.token.trim()))
      )
        throw new Error(ui.workbench.无法核对该任务对应的导出文件请重试);
      jobDeletePreview.value = result;
    } catch (e) {
      if (request === jobPreviewRequest && modal.value === 'delete-job' && jobDeleteTarget.value?.id === id) {
        jobDeletePreview.value = null;
        if (clearError || !jobDeleteError.value) jobDeleteError.value = e.message;
      }
    } finally {
      if (request === jobPreviewRequest) jobPreviewLoading.value = false;
    }
  }
  async function requestJobDelete(job) {
    const blocked = jobRemovalBlock(job);
    if (blocked) {
      tell(blocked);
      return;
    }
    closeContext();
    jobDeleteTarget.value = { ...job };
    jobDeletePreview.value = null;
    jobDeleteError.value = '';
    jobDeleteRecordOnly.value = false;
    abandonSave.value = false;
    modal.value = 'delete-job';
    await nextTick();
    document.querySelector('.job-delete-cancel')?.focus();
    void loadJobDeletePreview();
  }
  async function confirmJobRemoval() {
    if (modal.value !== 'delete-job' || modalBusy.value || jobDeleteBlock.value) return;
    const recordOnly = jobDeleteRecordOnly.value;
    if (
      !recordOnly &&
      (jobDeletePreview.value?.id !== jobDeleteTarget.value?.id ||
        typeof jobDeletePreview.value?.token !== 'string' ||
        !jobDeletePreview.value.token.trim())
    )
      return;
    const id = jobDeleteTarget.value.id,
      token = jobDeletePreview.value?.token;
    modalBusy.value = true;
    jobDeleteError.value = '';
    try {
      await api(
        `jobs/${encodeURIComponent(id)}/delete`,
        recordOnly
          ? { confirmed: true, recordOnly: true, abandonSave: abandonSave.value }
          : { confirmed: true, token }
      );
      state.value.jobs = state.value.jobs.filter(job => job.id !== id);
      jobHistory.value = jobHistory.value.filter(job => job.id !== id);
      modal.value = '';
      jobPreviewRequest++;
      jobDeleteTarget.value = null;
      jobDeletePreview.value = null;
      tell(recordOnly ? ui.workbench.任务记录已移除现有文件保留 : ui.workbench.导出任务删除成功, 'success');
      await refresh();
      await nextTick();
      focusJob(id);
    } catch (e) {
      jobDeleteError.value = e.message;
      if (!recordOnly) await loadJobDeletePreview(false);
    } finally {
      modalBusy.value = false;
    }
  }
  function resetJobPreview() {
    jobPreviewRequest++;
    jobPreviewLoading.value = false;
    jobDeleteTarget.value = null;
    jobDeletePreview.value = null;
  }
  return {
    jobMenu, jobDeleteTarget, jobDeletePreview, jobPreviewLoading, jobDeleteError, quickPublishTarget,
    jobDeleteRecordOnly, abandonSave, retrySaveTarget, retrySaveDirectory, retrySaveError, retrySavingIds,
    jobRetryErrors, jobMenuTarget, retrySaveJob, retrySaveBlock, retrySaveCategory, jobDeleteBlock,
    jobHistoryCursor, loadingJobHistory, myJobs, autoPostJobs, retryClock, retryAutoPostIds, quickPublications,
    canQuickPublish, openQuickPublish, copyPublicationDiagnostic, retryAutoPost, loadJobHistory, resetJobHistory,
    retryExportIds, abandonExport, retryExportJob, jobCancellationBlock, cancelJob, jobRemovalBlock,
    jobStatusText, jobDescription, focusJob, retrySaveReason, openRetrySave, browseRetryFolder, retryJobSave,
    showJobContext, loadJobDeletePreview, requestJobDelete, confirmJobRemoval, resetJobPreview
  };
}
