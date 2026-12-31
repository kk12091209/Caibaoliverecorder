import { bilibiliProgress, bilibiliHasOutput } from '../shared/bilibili-status.js';
import { BilibiliRecorder } from './bilibili-recorder.js';
import { BilibiliRoomResolver, isBilibiliLink } from './bilibili-room.js';
import { controlRoom, roomAnchor } from './recorder-platform.js';
import { serveBilibiliHls } from './bilibili-hls-bridge.js';
import { body, json } from './http-response.js';

export class BilibiliPlatform extends BilibiliRecorder {
  id = 'bilibili';

  constructor(store, options = {}) {
    super(store, options);
    this.resolver = options.bilibiliResolver || new BilibiliRoomResolver({ credentials: options.credentials });
  }

  get shutdownSignal() { return this.shutdown.signal; }
  get hasTargets() { return this.rooms.length > 0; }
  connectionPending(hasAnyTargets) { return !this.online && (this.hasTargets || !hasAnyTargets); }

  observeRecordings(opened) {
    this.onRecordingOpened = session => opened(session, this.id + ':' + session.room);
  }

  get roomNames() { return new Map(this.rooms.map(room => [Number(room.roomId), room.name])); }

  get roomSnapshots() {
    return this.rooms.map(room => {
      const snapshot = { ...room, platform:this.id };
      if (room.recording) {
        snapshot.recordingProgress = this.capture && room.recordingProgress
          ? {...this.capture.progress(room)} : bilibiliProgress(room);
        snapshot.recordingHasOutput = bilibiliHasOutput(room);
      }
      return snapshot;
    });
  }

  get anchors() {
    return this.roomSnapshots.map(room => roomAnchor(room, 'bilibili:' + room.roomId));
  }

  recordingForAnchor(key) {
    const room = Number(key.slice('bilibili:'.length));
    return this.store.get(`SELECT s.id,s.created FROM sessions s
      WHERE s.room=? AND s.status='recording' AND s.deleted_at=''
      AND EXISTS (SELECT 1 FROM sources src WHERE src.session=s.id AND src.closed=0 AND src.live_opened=1)
      ORDER BY s.created DESC LIMIT 1`, room);
  }

  matchesLink(url) { return isBilibiliLink(url); }

  ownsAnchor(key) {
    return key.startsWith('bilibili:');
  }

  async lookupRoom(id, signal) {
    const room = await this.resolver.room(id, { signal });
    if (!room) return null;
    const roomNumber = String(room.roomId);
    return { ...room, roomNumber, url: 'https://live.bilibili.com/' + roomNumber };
  }

  addAnchor(input, signal) {
    return this.addRoom({ ...input, autoRecord: true }, signal);
  }

  async anchorAction(key, action, input) {
    const roomId = Number(key.slice('bilibili:'.length));
    await controlRoom(this, roomId, action, input, {enableAuto:true});
    await this.poll();
  }

  async action(key, action, input) {
    await controlRoom(this, Number(key), action, input);
    await this.poll();
  }

  bindService(port) { this.editorPort = port; }

  async handleNativeRequest({req,res,p,url}, {ffmpeg,diagnostics,stopping}) {
    if (p === '/internal/recorder-hls') {
      await serveBilibiliHls(req, res, {
        token:this.webhookSecret, ffmpeg, diagnostics, stopping, shutdownSignal:this.shutdownSignal,
      });
      return true;
    }
    if (p !== '/internal/recorder-event' || req.method !== 'POST') return false;
    if (!this.webhookSecret || url.searchParams.get('token') !== this.webhookSecret)
      return json(res, {error:'无效事件来源。'}, 403);
    await this.event(await body(req));
    return json(res, {ok:true});
  }

  standbyStatus(available) {
    return this.standby.snapshot(this.rooms, this.online && !this.quitting && available);
  }

  standbyHeartbeat(watching, rescan, room) {
    this.standby.heartbeat(watching, rescan, room);
  }

  standbySpace() { return this.lifecycle.hasRecordingSpace(this.directory); }

  async exitRoomSnapshots() {
    try {
      return await this.roomsForExit();
    } catch (error) {
      this.error = error.message;
      return this.rooms;
    }
  }

  verifyCookie(options) {
    return this.resolver.verifyCookie(options);
  }

  async applySavedCredentials() {
    if (this.online || this.credentialPending) {
      await this.applyCredentials();
      return;
    }
    this.credentialStatus = {
      applied: false,
      error: this.credentials?.get(this.id) ? '已安全保存，连接录制核心后应用。' : '',
    };
    this.credentialRetry = true;
    this.credentialRetryAt = this.lifecycle.now();
  }
}
