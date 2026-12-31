import { BilibiliPlatform } from './bilibili-platform.js';
import { DouyinPlatform } from './douyin-platform.js';
import { XiaohongshuPlatform } from './xiaohongshu-platform.js';

// Engines are injected at service construction, never loaded from user data.
// A replacement owns all network, recording and shutdown work for ONE platform.
// In particular, do not instantiate the default writer alongside its replacement.
const defaults = {
  bilibili: (store, options) => new BilibiliPlatform(store, options),
  douyin: (store, options) => new DouyinPlatform(store, options),
  xiaohongshu: (store, options) => new XiaohongshuPlatform(store, options),
};

const methods = [
  'start', 'close', 'stopForExit', 'matchesLink', 'lookupRoom', 'addRoom', 'action',
  'ownsAnchor', 'addAnchor', 'anchorAction', 'observeRecordings', 'recordingForAnchor',
  'verifyCookie', 'applySavedCredentials',
];

export function createRecordingEngines(store, options) {
  const factories = options.engineFactories ?? {};
  for (const [id, factory] of Object.entries(factories)) {
    if (!Object.hasOwn(defaults, id) || typeof factory !== 'function')
      throw TypeError('录制引擎注册无效。');
  }
  const engines = new Map();
  let externalWriter;
  for (const [id, create] of Object.entries(defaults)) {
    const engine = (factories[id] ?? create)(store, options);
    if (engine?.id !== id || !('roomSnapshots' in engine) || !('anchors' in engine) || !('online' in engine) ||
        methods.some(name => typeof engine[name] !== 'function'))
      throw TypeError(id + ' 录制引擎接口不完整。');
    // Only a single irreversible external stop may follow the reversible
    // idle checks. If any check refuses, every paused monitor can resume.
    if (typeof engine.stopIdle === 'function') {
      if (externalWriter || engine.pauseIdle) throw TypeError('外部录制核心的空闲退出方式冲突。');
      externalWriter = engine;
    } else if (typeof engine.pauseIdle !== 'function' || typeof engine.resume !== 'function') {
      throw TypeError(id + ' 录制引擎缺少空闲暂停和恢复接口。');
    }
    engines.set(id, engine);
  }
  return {engines, externalWriter};
}
