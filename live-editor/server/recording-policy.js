import {randomUUID} from 'node:crypto';
import {renameSync} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {POLICY_FILES, POLICY_LIMIT, policyUid, readRecordingPolicy} from '../../shared/recording-policy.mjs';

const FOUR_HOURS = 4 * 60 * 60 * 1000;
const localDay = ms => new Date(ms).toDateString();
export const recordingRestricted = '该主播已被限制录制。';
export const recordingIdentityPending = '暂未确认主播账号，稍后重试。';

export class RecordingPolicy {
  constructor(store, {channel, fetcher=fetch, now=Date.now, publicKey} = {}) {
    Object.assign(this, {store, channel, fetcher, now, publicKey});
    this.coreFile = path.join(store.root, 'bilibili-recording-policy.json');
    this.entries = new Map();
    this.removals = new Set();
    this.requests = new Set();
    this.abort = new AbortController();
  }
  hasRules(platform) { return !!this.entries.get(platform)?.size && this.activeChannel === this.channel(); }
  blocked(platform, uid) {
    return !!this.entries.get(platform)?.has(policyUid(platform, uid)) && this.activeChannel === this.channel();
  }
  get switching() { return !!this.changingChannel || this.activeChannel !== this.channel(); }
  assertAllowed(platform, uid, {requireIdentity=true} = {}) {
    if (this.switching) throw new Error('正在切换录制规则，请稍后重试。');
    if (this.blocked(platform, uid)) throw new Error(recordingRestricted);
    if (requireIdentity && this.hasRules(platform) && !policyUid(platform, uid)) throw new Error(recordingIdentityPending);
  }
  stateKey(channel) { return 'recording-policy:' + channel; }
  async removeIfBlocked(platform, uid, name, remove) {
    if (this.changingChannel || !this.blocked(platform, uid)) return false;
    const task = remove();
    this.removals.add(task);
    try {
      await task;
      this.notice = '已按录制规则移除监控：' + name;
      return true;
    } finally { this.removals.delete(task); }
  }
  async changeChannel(channel, commit) {
    let settled;
    this.changingChannel = new Promise(resolve => { settled = resolve; });
    try {
      // Once a platform has issued stop/delete, finish under the policy that
      // authorized it. No new automatic removal enters during this interval.
      if (this.removals.size) await Promise.allSettled(this.removals);
      const cached = this.cached(channel, this.store.setting(this.stateKey(channel)));
      await this.apply(channel, cached, this.abort.signal, commit);
      this.error = '';
    } catch (error) {
      // If persisting the setting failed after rename, restore the policy for
      // the channel that is still selected before allowing new operations.
      const selected = this.channel();
      if (this.activeChannel !== selected)
        await this.apply(selected, this.cached(selected, this.store.setting(this.stateKey(selected))));
      throw error;
    } finally { this.changingChannel = null; settled(); }
    void this.check({force:true});
  }
  async apply(channel, policy, signal = this.abort.signal, commitChannel) {
    const entries = new Map();
    for (const {platform,uid} of policy?.entries ?? []) {
      if (!entries.has(platform)) entries.set(platform, new Set());
      entries.get(platform).add(uid);
    }
    const temporary = this.coreFile + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temporary, JSON.stringify([...(entries.get('bilibili') ?? [])]), {flag:'wx', mode:0o600});
      if (commitChannel) signal.throwIfAborted();
      else if (signal.aborted || this.channel() !== channel) return;
      // Commit the native file and the JS view in the same turn. A late rename
      // from an abandoned channel must never replace the new channel's file.
      renameSync(temporary, this.coreFile);
      this.entries = entries;
      this.activeChannel = channel;
      this.revision = policy?.revision ?? 0;
      commitChannel?.();
    } finally { await fs.rm(temporary, {force:true}); }
  }
  cached(channel, saved) {
    try { return readRecordingPolicy(saved?.envelope, channel, this.publicKey); }
    catch { return null; }
  }
  async restore() {
    const channel = this.channel();
    await this.apply(channel, this.cached(channel, this.store.setting(this.stateKey(channel))), this.abort.signal);
  }
  start() {
    if (this.timer || this.abort.signal.aborted) return;
    this.timer = setInterval(() => void this.check(), 60_000);
    this.timer.unref?.();
    void this.check();
  }
  check({force=false} = {}) {
    if (this.abort.signal.aborted) return Promise.resolve(this.snapshot());
    if (this.changingChannel) return this.changingChannel.then(() => this.check({force}));
    const channel = this.channel(), previous = this.pending;
    if (previous?.channel === channel && (!force || previous.force || previous.fetching)) return previous.done;
    previous?.controller.abort();
    const request = {channel, force, controller:new AbortController()};
    const signal = AbortSignal.any([this.abort.signal, request.controller.signal]);
    this.pending = request;
    request.done = this.refresh(request, signal).catch(error => {
      if (!signal.aborted && channel === this.channel()) {
        this.error = '暂时无法同步录制规则，沿用上次校验通过的名单。';
        this.store.diagnostics?.record('录制规则', error, {level:'警告'});
      }
    }).then(() => {
      if (!this.abort.signal.aborted && (signal.aborted || channel !== this.channel())) return this.check();
      return this.snapshot();
    }).finally(() => {
      this.requests.delete(request.done);
      if (this.pending === request) this.pending = null;
    });
    this.requests.add(request.done);
    return request.done;
  }
  async refresh(request, signal) {
    const {channel, force} = request, key = this.stateKey(channel), now = this.now();
    const saved = this.store.setting(key) ?? {};
    const cached = this.cached(channel, saved);
    if (channel !== this.activeChannel) {
      await this.apply(channel, cached, signal);
      if (signal.aborted || this.channel() !== channel) return;
      this.error = '';
    }
    const checkedAt = saved.checkedAt ?? 0;
    if (!force && checkedAt <= now && now - checkedAt < FOUR_HOURS && localDay(checkedAt) === localDay(now)) return;
    if (!force && this.lastAttempt?.channel === channel && now - this.lastAttempt.at < 15 * 60_000) return;
    request.fetching = true;
    this.lastAttempt = {channel,at:now};
    const response = await this.fetcher('https://caibao.media/releases/' + POLICY_FILES[channel], {
      signal:AbortSignal.any([signal, AbortSignal.timeout(5000)]), redirect:'error',
      headers:cached && saved.etag ? {'If-None-Match':saved.etag, 'Cache-Control':'no-cache'} : {'Cache-Control':'no-cache'},
    });
    if (signal.aborted || this.channel() !== channel) { await response.body?.cancel(); return; }
    if (response.status === 304 && cached) {
      this.store.setting(key, {...saved,checkedAt:now}); this.error = ''; return;
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error('录制规则请求失败：' + response.status); }
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > POLICY_LIMIT + 1024) throw new Error('录制规则文件过大。');
      chunks.push(chunk);
    }
    const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const policy = readRecordingPolicy(envelope, channel, this.publicKey);
    if (cached && (policy.revision < cached.revision ||
        policy.revision === cached.revision && envelope.data !== saved.envelope.data)) {
      throw new Error('官网返回了旧版或冲突的录制规则。');
    }
    if (signal.aborted || this.channel() !== channel) return;
    if (this.revision !== policy.revision) {
      await this.apply(channel, policy, signal);
      if (signal.aborted || this.channel() !== channel) return;
    }
    this.store.setting(key, {envelope,etag:response.headers.get('etag')||'',checkedAt:now});
    this.error = '';
  }
  snapshot() {
    return {channel:this.activeChannel, revision:this.revision ?? 0,
      checkedAt:this.store.setting(this.stateKey(this.activeChannel))?.checkedAt ?? 0,
      error:this.error ?? '',notice:this.notice ?? ''};
  }
  async close() {
    clearInterval(this.timer);
    this.abort.abort();
    await Promise.allSettled([...this.requests, ...this.removals, this.changingChannel]);
  }
}
