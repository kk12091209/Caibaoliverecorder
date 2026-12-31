import { DouyinRecorder } from './douyin-recorder.js';
import { isDouyinLink, resolveDouyinLink } from './douyin-room.js';
import { DouyinUserFollow } from './douyin-user-follow.js';
import { decimal, isDouyinMonitorLink, radioShareDetails } from './douyin-user-discovery.js';
import { controlRoom, roomAnchor } from './recorder-platform.js';
import { body, json } from './http-response.js';

const roomPrefix = 'douyin:';
const userPrefix = 'douyin-user:';

export class DouyinPlatform {
  id = 'douyin';

  constructor(store, options) {
    this.store = store;
    this.core = new DouyinRecorder(store, { credentials: options.credentials, ffmpeg: options.ffmpeg, ...options.douyin });
    this.following = new DouyinUserFollow(store, { recorder: this.core, ...options.douyinFollow });
    this.core.policy = options.policy;
    this.core.diskTargets = room => {
      const host=this.following.targets.get(room.metadata?.ownerId);
      const uids=new Set(room.followers.keys());
      if(host?.enabled && host.ownWebRid===room.webRid)uids.add(host.uid);
      return [...uids].map(uid=>this.following.targets.get(uid)).filter(Boolean);
    };
    for(const target of this.following.targets.values())this.core.migrateTargetDiskStop(target);
    this.roomTransfers = new Map();
    this.core.onRoomMetadata = (room, metadata) => this.adoptMonitoredRoom(room, metadata);
    this.core.anchorKeyForRecording = (room, metadata) => this.anchorKeyForRecording(room, metadata);
  }

  get resolver() { return this.core.resolver; }
  verifyCookie(options) { return this.resolver.verifyCookie(options); }
  get online() { return this.core.started && !this.core.closed; }
  get shutdownSignal() { return this.core.shutdown.signal; }
  get pollBusy() { return !!(this.core.polling || this.following.polling); }
  get roomSnapshots() { return this.core.rooms; }
  get followingSnapshot() { return this.following.snapshot; }
  get hasTargets() { return this.core.entries.size > 0 || this.following.targets.size > 0; }
  get hasEnabledFollowTargets() {
    return [...this.following.targets.values()].some(target => target.enabled);
  }

  get anchors() {
    return this.anchorsFor(this.followingSnapshot);
  }

  anchorsFor(targets) {
    const rooms = this.roomSnapshots.filter(room => !room.followOnly &&
      !targets.some(target => target.ownWebRid === room.webRid));
    return [
      ...rooms.map(room => roomAnchor(room, room.roomId)),
      ...targets.map(target => ({ ...target, key: userPrefix + target.uid, platform: this.id, legacy: false })),
    ];
  }

  observeRecordings(opened, reidentified) {
    this.core.onRecordingOpened = opened;
    this.onAnchorReidentified = reidentified;
  }

  recordingForAnchor(key) { return this.core.recordingForAnchor(key); }

  anchorKeyForRecording(room, metadata) {
    const host = this.following.targets.get(metadata.ownerId);
    if (host?.ownWebRid === room.webRid && (room.enabled || room.followers.get(host.uid) === metadata.roomId)) {
      return userPrefix + host.uid;
    }
    if (room.enabled && !room.followOnly) return roomPrefix + room.webRid;
    // One room can be shared by several monitored co-hosts. Only a single
    // verified follower can own the whole recording when the host is untracked.
    const followers = [...room.followers].filter(([uid, roomId]) =>
      roomId === metadata.roomId && this.following.targets.get(uid)?.enabled);
    return followers.length === 1 ? userPrefix + followers[0][0] : '';
  }

  matchesLink(url, kind) {
    return kind === 'anchor' ? isDouyinMonitorLink(url) : isDouyinLink(url);
  }

  ownsAnchor(key) {
    return key.startsWith(roomPrefix) || key.startsWith(userPrefix);
  }

  async lookupRoom(id, signal) {
    const room = await this.resolver.room(id, { signal,...radioShareDetails(this.following.radioShareForRoom(id)) });
    return room && { ...room, roomNumber: id, url: 'https://live.douyin.com/' + id };
  }

  start() {
    this.core.start();
    this.following.start();
  }

  async adoptMonitoredRoom(room, metadata) {
    if (room.followOnly || this.following.closed || this.core.closed || this.core.policy?.switching ||
        !decimal(metadata?.ownerId) || this.core.entries.get(room.webRid) !== room) return;
    if (this.roomTransfers.has(room.webRid)) return this.roomTransfers.get(room.webRid);

    const task = (async () => {
      const identity = { uid: metadata.ownerId, name: metadata.name, ownWebRid: room.webRid, secUid: '', profile: '',
        ...radioShareDetails(room.radioShare,metadata.ownerId,metadata.roomId||room.radioShare?.roomId) };
      const target = this.following.register(identity, { enabled: room.enabled });
      const previousKey = roomPrefix + room.webRid, key = userPrefix + target.uid;
      try {
        this.onAnchorReidentified?.(previousKey, key);
        if (room.recordingAnchorKey === previousKey) room.recordingAnchorKey = key;
      } catch (error) {
        this.store.diagnostics?.record('自动投稿', error, {level:'警告'});
      }
      if (room.enabled && !target.enabled) {
        target.enabled = true;
        target.state = '监控中，等待开播或连麦';
        this.following.save();
      }
      // Attach the running own-room capture before removing the old room intent.
      if (target.enabled && metadata.streaming) {
        target.generation++;
        target.abort?.abort();
        await this.following.check(target, { state: 'self-live', metadata });
      }
      if (this.core.entries.get(room.webRid) !== room) return;
      room.followOnly = true;
      room.enabled = false;
      room.autoRecord = false;
      this.core.save();
      await this.core.releaseFollow('', room.webRid);
    })().finally(() => this.roomTransfers.delete(room.webRid));
    this.roomTransfers.set(room.webRid, task);
    return task;
  }

  async addAnchor(input, shutdownSignal = this.shutdownSignal) {
    const target = await this.following.addAnchor(input.url, shutdownSignal);
    shutdownSignal.throwIfAborted();
    const room = this.core.entries.get(target.ownWebRid);
    const radioShare=this.following.targets.get(target.uid)?.radioShare;
    if (room) Object.assign(room,radioShareDetails(radioShare,room.metadata?.ownerId,room.metadata?.roomId||radioShare?.roomId));
    if (room && !room.followOnly) {
      const signal = AbortSignal.any([shutdownSignal, AbortSignal.timeout(15000)]);
      const metadata = await this.resolver.room(room.webRid, { signal,...radioShareDetails(radioShare) });
      signal.throwIfAborted();
      await this.adoptMonitoredRoom(room, metadata);
    }
    return this.anchors.find(anchor => anchor.key === userPrefix + target.uid);
  }

  async addRoom(input, shutdownSignal = this.shutdownSignal) {
    const signal=AbortSignal.any([shutdownSignal,AbortSignal.timeout(15000)]);
    const room = await resolveDouyinLink(input.url,{request:this.core.request,signal});
    signal.throwIfAborted();
    return this.core.add(room, input.autoRecord !== false, shutdownSignal);
  }

  async anchorAction(key, action, input) {
    if (key.startsWith(userPrefix)) {
      const uid = key.slice(userPrefix.length);
      if (action === 'remove') await this.following.remove(uid, input.confirmed);
      else {
        const target=this.following.targets.get(uid);
        if(action==='start' && target){
          this.core.policy?.assertAllowed(this.id,uid);
          const generation=target.generation;
          await this.core.clearDiskStop(target.active?.webRid||target.ownWebRid,target,
            ()=>this.following.targets.get(uid)===target && target.generation===generation);
        }
        await this.following.enable(uid, action === 'start');
        const room=action==='start' && target && this.core.entries.get(target.active?.webRid||target.ownWebRid);
        if(room)this.core.maybeRecord(room);
      }
      return;
    }

    const webRid = key.slice(roomPrefix.length);
    await this.roomTransfers.get(webRid);
    const target = [...this.following.targets.values()].find(item => item.ownWebRid === webRid);
    if (target) return this.anchorAction(userPrefix + target.uid, action, input);
    return this.action(key, action, input);
  }

  async action(key, action, input) {
    this.core.room(key);
    const webRid = key.slice(roomPrefix.length);
    if (action === 'stop' || (action === 'remove' && input.confirmed === true)) {
      await this.following.pauseRoom(webRid);
    }
    if (!this.core.entries.has(webRid) && ['stop', 'remove'].includes(action)) return;
    await controlRoom(this.core, key, action, input);
  }

  describeFollowing(history) { return this.following.describeTargets(history); }

  async handleFollowRequest({p,req,res}) {
    const match = p.match(/^\/api\/follow-users\/(\d{1,20})\/(history|enable|remove)$/);
    if (match?.[2] === 'history' && req.method === 'GET') {
      const uid = match[1];
      if (!this.following.targets.has(uid)) return json(res, {error:'跟随用户不存在。'}, 404);
      return json(res, {history:this.following.histories([uid]).get(uid) || []});
    }
    if (req.method !== 'POST') return false;
    if (p === '/api/follow-users') return json(res, await this.following.add((await body(req)).url));
    if (!match || match[2] === 'history') return false;
    const input = await body(req);
    if (match[2] === 'enable') await this.following.enable(match[1], input.enabled);
    else await this.following.remove(match[1], input.confirmed);
    return json(res, {following:this.followingSnapshot});
  }

  setChatRateLimit(value) { this.core.chat.setRateLimit(value); }
  async stopForExit() {
    try { await this.following.close(); }
    finally { await this.core.stopForExit(); }
  }
  pauseIdle() { return this.core.pauseIdle(); }
  resume() { this.core.resume(); }

  async close() {
    try { await this.following.close(); }
    finally { await this.core.close(); }
  }

  async applySavedCredentials() {
    try {
      await this.core.applyCredentials();
      return 'applied';
    } catch {
      this.store.diagnostics?.record('抖音 Cookie', '已更新安全保存项；当前弹幕连接刷新失败，将在后续连接时重试。', { level: '警告' });
      return 'pending';
    }
  }
}
