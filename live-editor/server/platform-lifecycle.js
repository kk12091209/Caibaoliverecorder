import { ui } from '../shared/ui-copy.js';
import { platformLabel } from '../shared/platforms.js';

// Run every shutdown hook, including those after a synchronous failure. Report
// failure only once all writers have settled so desktop exit remains retryable.
async function settleAll(tasks) {
  const results = await Promise.allSettled(tasks.map(async task => task()));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

export class PlatformLifecycle {
  constructor(platforms, store, policy) {
    this.platforms = platforms;
    this.store = store;
    this.policy = policy;
    this.shutdown = new AbortController();
    this.pending = new Map();
    this.failed = new Set();
    this.error = '';
  }

  get signal() { return this.shutdown.signal; }
  get starting() {
    if (this.launch) return this.launch;
    for (const platform of this.platforms.values()) if (platform.starting) return platform.starting;
    return null;
  }

  status(platform) {
    const closed = this.signal.aborted || platform.shutdownSignal?.aborted;
    const failed = this.failed.has(platform);
    return {
      online: !closed && !failed && !!platform.online,
      starting: !closed && (this.pending.has(platform) || !!platform.starting),
      error: failed ? ui.recorderStatus.启动失败 : platform.error || '',
    };
  }

  startPlatform(platform) {
    const pending = this.pending.get(platform);
    if (pending) return pending;
    if (platform.shutdownSignal?.aborted) return false;
    if (platform.online && !this.failed.has(platform)) return true;
    this.failed.delete(platform);
    const task = this.launchPlatform(platform).finally(() => this.pending.delete(platform));
    this.pending.set(platform, task);
    return task;
  }

  async launchPlatform(platform) {
    try {
      // A disconnected adapter may return false and reconnect on its own.
      // Its live status must remain authoritative after that first attempt.
      return await platform.start(this.signal) !== false;
    } catch (error) {
      if (!this.signal.aborted) {
        this.failed.add(platform);
        this.store.diagnostics?.record(platformLabel(platform.id) + '录制服务启动', error, {level:'错误'});
      }
      return false;
    }
  }

  start() {
    if (this.signal.aborted) return Promise.resolve(false);
    this.error = '';
    try {
      this.policy?.start();
    } catch (error) {
      this.error = ui.recorderStatus.规则同步未启动;
      this.store.diagnostics?.record('录制规则启动', error, {level:'错误'});
    }
    const tasks = [...this.platforms.values()].map(platform => this.startPlatform(platform));
    const launch = Promise.all(tasks)
      .then(results => !this.signal.aborted && results.some(Boolean))
      .finally(() => { if (this.launch === launch) this.launch = null; });
    this.launch = launch;
    return launch;
  }

  cancelRequests() {
    this.shutdown.abort(Object.assign(Error('录制监控已关闭。'), {code:'RECORDER_CLOSED'}));
  }

  async stopForExit(rooms) {
    this.cancelRequests();
    await settleAll([...this.platforms.values()].map(platform => () =>
      platform.stopForExit(rooms.filter(room => (room.platform || 'bilibili') === platform.id))));
  }

  close() {
    this.cancelRequests();
    return this.closing ??= settleAll([
      ...[...this.platforms.values()].map(platform => () => platform.close?.()),
      () => this.policy?.close(),
      () => this.launch,
    ]);
  }
}
