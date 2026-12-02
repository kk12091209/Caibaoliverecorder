import { FlvRecorder } from './flv-recorder.js';
import { DouyinResolver, DOUYIN_USER_AGENT, safeStreamUrl, safeStreamRedirect, safeDouyinHlsResource } from './douyin-room.js';
import { DouyinChat } from './douyin-chat.js';
import { chatStatusMessage } from './douyin-chat-status.js';
import { radioShareDetails } from './douyin-user-discovery.js';

export { xmlText, writeAll, chatXml } from './flv-recorder.js';

export class DouyinRecorder extends FlvRecorder {
  roomLookupDetails(room) {
    return radioShareDetails(room.radioShare);
  }

  entry(saved) {
    return Object.assign(super.entry(saved),this.roomLookupDetails(saved));
  }

  async add(descriptor,autoRecord=true) {
    const details=this.roomLookupDetails(descriptor);
    if (!details.radioShare) return super.add(descriptor,autoRecord);
    this.assertOpen();
    const signal=AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(15000)]);
    const metadata=await this.resolver.room(descriptor.webRid,{signal,...details});
    const verified=radioShareDetails(details.radioShare,metadata.ownerId||'',metadata.roomId||details.radioShare.roomId);
    if (metadata.webRid!==descriptor.webRid||!verified.radioShare) throw Error('分享链接与当前直播间不一致，请重新复制。');
    const result=await super.add({...descriptor,metadata:{...metadata,...verified}},autoRecord);
    const room=this.entries.get(descriptor.webRid);
    if (!room) return result;
    Object.assign(room,verified);
    room.nextPoll=0;
    if (!room.active&&!room.actualRoom) {
      room.metadata=metadata;room.streaming=metadata.streaming;
      room.name=metadata.name;room.title=metadata.title;
      this.maybeRecord(room);
    }
    this.save();
    return this.rooms.find(row=>row.webRid===room.webRid);
  }

  validateMetadata(room,metadata,requested) {
    if (requested && (room.radioShare?.roomId!==requested.radioShare?.roomId||
        room.radioShare?.ownerId!==requested.radioShare?.ownerId)) return false;
    if (room.radioShare && (metadata.ownerId&&room.radioShare.ownerId!==metadata.ownerId ||
        metadata.roomId&&room.radioShare.roomId!==metadata.roomId)) delete room.radioShare;
  }

  constructor(store, { credentials, ...options } = {}) {
    super(store, {
      platform: 'douyin', label: '抖音',
      resolver: new DouyinResolver({ credentials }), chat: new DouyinChat(),
      userAgent: DOUYIN_USER_AGENT, referer: 'https://live.douyin.com/',
      streamUrl: safeStreamUrl, streamRedirect: safeStreamRedirect, streamResource: safeDouyinHlsResource, chatStatusMessage,
      ...options,
    });
  }
}
