import { ui } from '../shared/ui-copy.js';
import { recordingOrigins } from './recording-origins.js';
import { createRecordingEngines } from './recording-engines.js';
import { platformSignal } from './recorder-platform.js';
import { PlatformLifecycle } from './platform-lifecycle.js';
import { discoverRoomNumber, numericRoomId } from './room-lookup.js';

export class MultiPlatformRecorder {
  constructor(store, options = {}) {
    this.store = store;
    this.policy = options.policy;
    const {engines, externalWriter} = createRecordingEngines(store, options);
    this.platforms = engines;
    this.externalWriter = externalWriter;
    this.bilibili = engines.get('bilibili');
    this.douyin = engines.get('douyin');
    this.xiaohongshu = engines.get('xiaohongshu');
    this.lifecycle = new PlatformLifecycle(this.platforms, store, this.policy);
  }

  get rooms() {
    return [...this.platforms.values()].flatMap(platform => platform.roomSnapshots);
  }

  get anchors() {
    return [...this.platforms.values()].flatMap(platform => platform.anchors);
  }

  anchorsFor(following) {
    return [...this.platforms.values()].flatMap(platform => platform.anchorsFor?.(following) ?? platform.anchors);
  }

  observeRecordings(opened, reidentified) {
    for (const platform of this.platforms.values()) platform.observeRecordings(opened, reidentified);
  }

  recordingForAnchor(key) { return this.platformForAnchor(key)?.recordingForAnchor?.(key); }

  get starting() { return this.lifecycle.starting; }
  get pollBusy() { return [...this.platforms.values()].some(platform => platform.pollBusy); }
  get port() { return this.externalWriter?.port ?? 0; }
  bindService(port) {
    for (const engine of this.platforms.values()) engine.bindService?.(port);
  }

  async handleNativeRequest(request, context) {
    for (const engine of this.platforms.values()) {
      if (engine.handleNativeRequest && await engine.handleNativeRequest(request, context)) return true;
    }
    return false;
  }

  get roomNames() {
    return this.bilibili.roomNames ?? new Map(this.bilibili.roomSnapshots.map(room => [Number(room.roomId), room.name]));
  }

  get connectionPending() {
    // Do not relax the safety gate for an external writer that may still be recording.
    const platforms = [...this.platforms.values()];
    const hasTargets = platforms.some(platform => platform.hasTargets);
    return platforms.some(platform => platform.connectionPending?.(hasTargets));
  }
  get hasEnabledFollowTargets() {
    return [...this.platforms.values()].some(platform => platform.hasEnabledFollowTargets);
  }

  platformStates() {
    return Object.fromEntries([...this.platforms].map(([id, platform]) => [id, this.lifecycle.status(platform)]));
  }

  statusSnapshot() {
    const platforms = this.platformStates();
    return {
      platforms,
      online: Object.values(platforms).some(platform => platform.online),
      serviceError: this.lifecycle.error,
      // Compatibility fields for workbenches that predate per-platform states.
      biliOnline: platforms.bilibili.online,
      douyinOnline: platforms.douyin.online,
      xiaohongshuOnline: platforms.xiaohongshu.online,
      error: platforms.bilibili.error,
      policy: this.policy?.snapshot(),
    };
  }

  start() { return this.lifecycle.start(); }

  platformForLink(url, kind) {
    const match = [...this.platforms.values()].find(platform => platform.matchesLink?.(url, kind));
    if (!match) throw Error(ui.recorderStatus.未识别链接);
    return match;
  }

  async lookupInput(input, kind) {
    this.lifecycle.signal.throwIfAborted();
    const number = numericRoomId(input.url);
    if (!number) return { input, platform: this.platformForLink(input.url, kind) };

    const signal = AbortSignal.any([this.lifecycle.signal, AbortSignal.timeout(10000)]);
    const { candidates, unavailable } = await discoverRoomNumber(number, this.platforms.values(), { signal });
    this.lifecycle.signal.throwIfAborted();
    if (!candidates.length) {
      if (kind === 'anchor') {
        throw Error(unavailable.length ? '主播查询失败，请重试或使用分享链接。' : '未找到主播，请检查房间号。');
      }
      throw Error(unavailable.length ? '房间查询失败，请重试或使用直播链接。' : '未找到直播间，请检查房间号。');
    }
    if (candidates.length > 1 || unavailable.length) {
      return { selection: { needsSelection: true, candidates, unavailable } };
    }
    const candidate = candidates[0];
    return { input: { ...input, url: candidate.url }, platform: this.platforms.get(candidate.platform) };
  }

  async add(input, kind) {
    const target = await this.lookupInput(input, kind);
    const {signal} = this.lifecycle;
    signal.throwIfAborted();
    if (target.selection) return target.selection;
    const {platform} = target;
    const request = platformSignal(platform, signal);
    request.throwIfAborted();
    return kind === 'anchor' ? platform.addAnchor(target.input, request) : platform.addRoom(target.input, request);
  }

  addAnchor(input) { return this.add(input, 'anchor'); }
  addRoom(input) { return this.add(input, 'room'); }

  platformForAnchor(key) {
    return [...this.platforms.values()].find(platform => platform.ownsAnchor(key));
  }

  async anchorAction(key, action, input = {}) {
    this.lifecycle.signal.throwIfAborted();
    if (!['start', 'stop', 'remove'].includes(action)) throw Error('主播操作无效。');
    const id = String(key);
    const platform = this.platformForAnchor(id);
    if (!platform) throw Error('监控主播不存在。');
    return platform.anchorAction(id, action, input);
  }

  action(key, action, input = {}) {
    this.lifecycle.signal.throwIfAborted();
    const id = String(key);
    const separator = id.indexOf(':');
    const prefix = separator < 0 ? '' : id.slice(0, separator);
    const platform = separator < 0 ? this.bilibili : this.platforms.get(prefix);
    if (!platform) throw Error(ui.recorderStatus.未知平台);
    return platform.action(id, action, input);
  }

  materialOrigins(sessions, names = this.roomNames) {
    this.readOrigins ??= recordingOrigins(this.store);
    return this.readOrigins(sessions, names);
  }

  async roomsForExit() {
    const rooms = await Promise.all([...this.platforms.values()].map(platform =>
      platform.exitRoomSnapshots ? platform.exitRoomSnapshots() : platform.roomSnapshots));
    return rooms.flat();
  }

  rememberExitRooms(rooms) {
    for (const platform of this.platforms.values()) {
      platform.rememberExitRooms?.(rooms.filter(room => (room.platform || 'bilibili') === platform.id));
    }
  }

  stopForExit(rooms) { return this.lifecycle.stopForExit(rooms); }

  async stopIdle() {
    if (this.hasEnabledFollowTargets) return false;
    const paused = [];
    let stopped = false;
    try {
      for (const platform of this.platforms.values()) {
        if (!platform.pauseIdle) continue;
        if (!await platform.pauseIdle()) return false;
        paused.push(platform);
      }
      // Stopping the independent core is irreversible. It must be last.
      stopped = this.externalWriter ? await this.externalWriter.stopIdle() : true;
      return stopped;
    } finally {
      if (!stopped) for (const platform of paused) platform.resume();
    }
  }

  close() { return this.lifecycle.close(); }
}
