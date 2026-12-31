import {FlvRecorder} from './flv-recorder.js';
import { controlRoom } from './recorder-platform.js';
import {XiaohongshuResolver, XHS_USER_AGENT, isXiaohongshuLink, safeXiaohongshuStream, safeXiaohongshuRedirect, safeXiaohongshuResource} from './xiaohongshu-room.js';
import {XiaohongshuChat} from './xiaohongshu-chat.js';
import {XiaohongshuWebSession} from './xiaohongshu-web-session.js';

const userPrefix = 'xiaohongshu-user:';
const roomPrefix = 'xiaohongshu:';

export class XiaohongshuPlatform {
  id = 'xiaohongshu';

  constructor(store, options = {}) {
    this.store = store;
    this.credentials = options.credentials;
    this.session = options.xiaohongshu?.session || new XiaohongshuWebSession(store.root, {credentials: options.credentials, ...options.xiaohongshu?.browser});
    this.core = new FlvRecorder(store, {
      platform: this.id,
      label: '小红书',
      resolver: new XiaohongshuResolver({session: this.session}),
      chat: new XiaohongshuChat({session: this.session}),
      userAgent: XHS_USER_AGENT,
      referer: 'https://www.xiaohongshu.com/',
      streamUrl: safeXiaohongshuStream,
      streamRedirect: safeXiaohongshuRedirect,
      streamResource: safeXiaohongshuResource,
      ffmpeg: options.ffmpeg,
      ...options.xiaohongshu,
    });
    this.core.policy = options.policy;
    if (this.core.resolver instanceof XiaohongshuResolver && !this.core.resolver.session) this.core.resolver.session = this.session;
    this.targets = new Map();
    this.nextCheck = new Map();
    this.profileErrors = new Map();
    this.profileShutdown = new AbortController();
    this.operations = new Map();
    this.intentVersion = 0;
    this.changedIntent = new Map();
    const saved = store.setting('xiaohongshu-anchors');
    for (const target of Array.isArray(saved) ? saved : []) {
      if (/^[a-f0-9]{24}$/.test(target?.uid || '') && this.targets.size < 64 &&
          (!target.roomId || /^[1-9]\d{0,19}$/.test(target.roomId))) {
        this.targets.set(target.uid, {
          uid: target.uid,
          name: String(target.name || '小红书主播').slice(0, 100),
          roomId: target.roomId || '',
          enabled: target.enabled !== false,
        });
      }
    }
    // A crash between attaching a new broadcast and removing the previous
    // room must not restart an orphan capture on the next launch.
    const associatedRooms = new Set([...this.targets.values()].map(target => target.roomId));
    for (const id of this.core.entries.keys()) {
      if (!associatedRooms.has(id)) this.core.entries.delete(id);
    }
    for (const target of this.targets.values()) {
      if (!target.roomId) continue;
      this.core.migrateTargetDiskStop(target);
      const room = this.core.entries.get(target.roomId);
      if (room) room.enabled = target.enabled;
      else this.core.entries.set(target.roomId, this.core.entry({webRid: target.roomId, name: target.name, enabled: target.enabled}));
    }
    this.core.diskTargets = room => [...this.targets.values()].filter(target=>target.roomId===room.webRid);
    this.core.validateMetadata = (room, metadata) => {
      room.endCandidate = null;
      const target = [...this.targets.values()].find(target => target.roomId === room.webRid);
      if (target && target.uid !== metadata.ownerId) throw Error('小红书直播间的主播身份已变化，等待重新核验。');
    };
    this.core.onRoomLookupError = (room,error) => {
      if (error.code !== 'XHS_ROOM_ENDED') {room.endCandidate=null;return false;}
      // Do not interrupt a working stream on a sparse H5 response. Only a
      // disconnected, previously verified recording may be closed by profile.
      const target = this.targets.get(room.metadata?.ownerId);
      if (!target?.enabled || target.roomId !== room.webRid || room.active) return false;
      if (room.session && room.actualRoom === room.webRid && room.endCandidate?.session !== room.session) {
        // A reconnected source can reuse its session ID. Its old in-flight
        // profile check must not confirm an end reported after reconnection.
        room.endCandidate = {session:room.session};
        this.nextCheck.delete(target.uid);
      }
      if (!room.blocked && !room.storageFullStopped) room.error = room.session ? error.message : '';
      room.nextPoll = this.core.now() + 30000;
      return true;
    };
    this.core.anchorKeyForRecording = (room, metadata) => {
      const target = this.targets.get(metadata.ownerId);
      return target?.roomId === room.webRid ? userPrefix + target.uid : '';
    };
  }

  observeRecordings(opened) { this.core.onRecordingOpened = opened; }
  recordingForAnchor(key) { return this.core.recordingForAnchor(key); }
  get resolver() { return this.core.resolver; }
  get online() { return this.core.started && !this.core.closed; }
  get shutdownSignal() { return this.core.shutdown.signal; }
  get pollBusy() { return !!(this.core.polling || this.checking); }
  get hasTargets() { return this.targets.size > 0; }
  get hasEnabledFollowTargets() { return [...this.targets.values()].some(target => target.enabled); }
  get roomSnapshots() { return this.core.rooms; }
  get anchors() {
    const rooms = this.core.rooms;
    return [...this.targets.values()].map(target => {
      const room = rooms.find(room => room.webRid === target.roomId);
      return {
        ...room, ...target, storageFullStopped:!!room?.storageFullStopped || this.core.targetDiskStopped(target),
        key: userPrefix + target.uid, platform: this.id, legacy: false,
        recording: !!room?.recording, ownWebRid: target.roomId,
        state: !target.enabled ? '已停止' : room?.recording ? '本人直播中' :
          this.profileErrors.has(target.uid) ? '待确认：' + this.profileErrors.get(target.uid) :
          room?.error ? '待确认：' + room.error : '监控中，等待核验开播状态',
        history: [],
      };
    });
  }

  save(targets=this.targets) { this.store.setting('xiaohongshu-anchors', [...targets.values()].map(({uid,name,roomId,enabled})=>({uid,name,roomId,enabled}))); }
  matchesLink(input) { return isXiaohongshuLink(input); }
  ownsAnchor(key) { return key.startsWith(roomPrefix) || key.startsWith(userPrefix); }

  // Serialize changes to one broadcaster so an older add/start cannot finish
  // after a newer stop/remove and silently restore that recording intent.
  change(uid, operation) {
    const previous = this.operations.get(uid) || Promise.resolve();
    const pending = previous.catch(() => {}).then(() => {
      this.core.assertOpen();
      return operation();
    }).finally(() => {
      if (this.operations.get(uid) === pending) this.operations.delete(uid);
    });
    this.operations.set(uid, pending);
    return pending;
  }

  async lookupRoom(id, signal) {
    if (!/^[1-9]\d{14,19}$/.test(id)) return null;
    const metadata = await this.resolver.room(id, {signal});
    return metadata && {...metadata, roomNumber: id, url: 'https://www.xiaohongshu.com/livestream/' + id};
  }

  async addAnchor(input, shutdownSignal = this.shutdownSignal) {
    const version = this.intentVersion;
    const signal = AbortSignal.any([shutdownSignal, AbortSignal.timeout(15000)]);
    const resolved = await this.resolver.resolve(input.url, {signal});
    signal.throwIfAborted();
    return this.change(resolved.uid, async () => {
      shutdownSignal.throwIfAborted();
      this.core.policy?.assertAllowed(this.id,resolved.uid);
      if ((this.changedIntent.get(resolved.uid) || 0) > version) throw Error('小红书监控操作已变化，请重新添加。');
      const previous = this.targets.get(resolved.uid);
      if (!previous && this.targets.size >= 64) throw Error('最多同时监控 64 个小红书主播。');
      const target = {...previous, uid: resolved.uid, name: resolved.name, enabled: true,
        roomId: resolved.metadata?.roomId || previous?.roomId || ''};
      if (resolved.metadata) await this.attach(target, resolved.metadata, previous?.roomId, shutdownSignal);
      else {
        this.targets.set(target.uid, target);
        this.save();
        if (target.roomId && !this.core.entries.get(target.roomId)?.enabled) await this.core.startRoom(target.roomId,{manual:false});
      }
      this.nextCheck.delete(target.uid);
      this.wake();
      return {...this.anchors.find(anchor => anchor.uid === target.uid),
        needsCookie: !this.session.cookie() && !this.credentials?.isExpired('xiaohongshu')};
    });
  }

  addRoom(input, signal) { return this.addAnchor(input, signal); }

  async anchorAction(key, action, input = {}) {
    if (key.startsWith(roomPrefix)) return this.action(key, action, input);
    if (!['start', 'stop', 'remove', 'auto'].includes(action)) throw Error('主播操作无效。');
    this.changedIntent.set(key.slice(userPrefix.length), ++this.intentVersion);
    if (this.checkTarget === key.slice(userPrefix.length)) this.checkAbort?.abort();
    return this.change(key.slice(userPrefix.length), async () => {
      const target = this.targets.get(key.slice(userPrefix.length));
      if (!target) throw Error('小红书监控主播不存在。');
      if (action === 'remove' && input.confirmed !== true) throw Error('请确认移除这个监控主播。');
      if(action==='start'||action==='auto'&&input.enabled===true)this.core.policy?.assertAllowed(this.id,target.uid);
      if (action==='start') await this.core.clearDiskStop(target.roomId,target);
      if (action !== 'auto') {
        target.enabled = action === 'start';
        this.save();
      }
      if (target.roomId && (action !== 'remove' || this.core.entries.has(target.roomId))) {
        await controlRoom(this.core, target.roomId, action, input, {manual:false});
      }
      if (action === 'remove') {this.targets.delete(target.uid);this.nextCheck.delete(target.uid);this.profileErrors.delete(target.uid);}
      else target.enabled = target.roomId ? this.core.entries.get(target.roomId).enabled :
        action === 'start' || action === 'auto' && input.enabled === true;
      this.save();
      if (target.enabled) {this.nextCheck.delete(target.uid);this.wake();}
    });
  }

  action(key, action, input) {
    const roomId = key.slice(roomPrefix.length);
    const target = [...this.targets.values()].find(target => target.roomId === roomId);
    if (!target) throw Error('小红书监控主播不存在。');
    return this.anchorAction(userPrefix + target.uid, action, input);
  }

  async attach(target, metadata, previousRoom = target.roomId, signal = this.shutdownSignal) {
    this.core.assertOpen();
    const id = metadata.roomId;
    if (metadata.ownerId !== target.uid || metadata.webRid !== id || !/^[1-9]\d{0,19}$/.test(id))
      throw Error('小红书主页与直播间的主播身份不一致。');
    this.core.policy?.assertAllowed(this.id,target.uid);
    this.core.validateMetadata({webRid:id},metadata);
    if (this.targets.get(target.uid) !== target || previousRoom !== id || !this.core.entries.has(id)) {
      await this.bindRoom(target,metadata,previousRoom,signal);
    }
    const room = this.core.entries.get(id);
    room.endCandidate = null;
    if (!room.active) {
      room.metadata = metadata;
      room.streaming = metadata.streaming;
      room.name = metadata.name;
      room.title = metadata.title;
    }
    if (!room.enabled) await this.core.startRoom(target.roomId,{manual:false});
    else this.core.maybeRecord(room);
  }

  async bindRoom(target,metadata,previousRoom,signal) {
    const id = metadata.roomId;
    const previous = previousRoom && previousRoom !== id && this.core.entries.get(previousRoom);
    const enabled = previous?.enabled;
    try {
      if (previous) {
        previous.enabled = false;
        await this.core.finish(previous);
        this.core.assertOpen();
        signal.throwIfAborted();
        this.core.policy?.assertAllowed(this.id,target.uid);
        this.core.validateMetadata({webRid:id},metadata);
      }
      // The new broadcast reuses the previous room's single slot. Commit the
      // two snapshots together before publishing either to pollers or writers.
      const entries = new Map(this.core.entries);
      if (previous) entries.delete(previousRoom);
      if (!entries.has(id)) entries.set(id,this.core.resolvedEntry(metadata,true));
      const targets = new Map(this.targets);
      targets.set(target.uid,{...target,roomId:id});
      if (entries.size > 64 || targets.size > 64) throw Error('最多同时监控 64 个小红书主播。');
      const rooms = this.core.roomSettings(entries);
      this.store.transaction(()=>{
        this.save(targets);
        this.store.setting('xiaohongshu-rooms',rooms);
      });
      this.core.savedRoomsJson = JSON.stringify(rooms);
      this.core.entries = entries;
      target.roomId = id;
      this.targets.set(target.uid,target);
    } catch (error) {
      if (previous) previous.enabled = enabled;
      throw error;
    }
  }

  wake() {
    if (!this.core.started || this.core.closed || this.paused || this.checkTimer) return;
    this.checkTimer = setTimeout(() => {
      this.checkTimer = null;
      void this.checkProfiles().finally(() => this.schedule());
    }, 0);
  }

  schedule() {
    if (!this.core.started || this.core.closed || this.paused || this.checkTimer || !this.targets.size) return;
    this.checkTimer = setTimeout(() => {
      this.checkTimer = null;
      void this.checkProfiles().finally(() => this.schedule());
    }, 5000);
  }

  checkProfiles() {
    if (this.core.closed || this.paused || !this.resolver.profileStatus) return Promise.resolve();
    if (this.checking) return this.checking;
    const restricted = [...this.targets.values()].find(item => {
      const room=this.core.entries.get(item.roomId);
      return this.core.policy?.blocked(this.id,item.uid)&&!room?.recording&&!(room&&this.core.continuesBroadcast(room));
    });
    if(restricted){
      this.checking=this.core.policy.removeIfBlocked(this.id,restricted.uid,restricted.name,
        ()=>this.anchorAction(userPrefix+restricted.uid,'remove',{confirmed:true}))
        .catch(error=>this.core.reportPollError(error))
        .finally(()=>{this.checking=null;});
      return this.checking;
    }
    const now = Date.now();
    const due = item => this.nextCheck.get(item.uid) ?? 0;
    const target = [...this.targets.values()]
      .sort((a,b) => due(a)-due(b))
      .find(item => item.enabled && !this.core.entries.get(item.roomId)?.recording && now >= due(item));
    if (!target) return Promise.resolve();
    this.nextCheck.set(target.uid, Date.now() + 120000);
    const version = this.changedIntent.get(target.uid);
    const room = this.core.entries.get(target.roomId);
    const endCandidate = room?.endCandidate;
    this.checkTarget = target.uid;
    this.checkAbort = new AbortController();
    const signal = AbortSignal.any([this.profileShutdown.signal, this.checkAbort.signal, AbortSignal.timeout(25000)]);
    this.checking = (async () => {
      try {
        const status = await this.resolver.profileStatus(target.uid, {signal});
        if (signal.aborted) return;
        const metadata = status.streaming ? await this.resolver.room(status.roomId, {signal}) : null;
        await this.change(target.uid, async () => {
          if (!target.enabled || this.targets.get(target.uid) !== target ||
              this.changedIntent.get(target.uid) !== version || signal.aborted) return;
          this.profileErrors.delete(target.uid);
          if (typeof status.name === 'string' && status.name && target.name !== status.name.slice(0,100)) {target.name=status.name.slice(0,100);this.save();}
          if (metadata) await this.attach(target, metadata);
          else if (endCandidate && status.streaming === false && status.uid === target.uid &&
              this.core.entries.get(target.roomId) === room && room.endCandidate === endCandidate &&
              room.session === endCandidate.session && room.actualRoom === target.roomId && room.metadata?.ownerId === target.uid &&
              !room.active && !room.pendingSourceClose && this.store.session(room.session)?.status === 'waiting') {
            room.streaming = false;
            room.metadata = {...room.metadata,streaming:false,stream:null,streams:[]};
            await this.core.finish(room);
            room.endCandidate = null;
            if (!room.blocked && !room.storageFullStopped) room.error = '';
          }
        });
      } catch (error) {
        if (!this.core.closed && !this.paused && target.enabled && this.targets.get(target.uid) === target && this.changedIntent.get(target.uid) === version) {
          this.profileErrors.set(target.uid, error.message);
        }
      }
    })().finally(() => { this.checking = null;this.checkAbort = null;this.checkTarget = null; });
    return this.checking;
  }

  verifyCookie(options) { return this.session.verifyCookie(options); }
  setChatRateLimit(value) { this.core.chat.setRateLimit?.(value); }
  async applySavedCredentials() {
    await this.session.reset();
    for (const room of this.core.entries.values()) {
      if (room.sourceId) this.core.chat.update?.(room.sourceId, {}, {reauthenticate: true});
    }
    this.nextCheck.clear();
    this.profileErrors.clear();
    this.wake();
    return 'applied';
  }

  start() { this.core.start();this.wake(); }
  async stopProfiles() {
    this.paused = true;
    clearTimeout(this.checkTimer);
    this.profileShutdown.abort();
    await this.checking;
  }
  async stopForExit() {
    try { await this.stopProfiles(); }
    finally { await this.core.stopForExit(); }
  }
  pauseIdle() { return this.core.pauseIdle(); }
  resume() { this.core.resume(); }
  async close() {
    try {
      try { await this.stopProfiles(); }
      finally { await this.core.close(); }
    } finally {
      await Promise.allSettled(this.operations.values());
      await this.session.close();
    }
  }
}
