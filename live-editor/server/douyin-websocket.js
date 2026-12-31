import {douyinChatError} from './douyin-chat-status.js';
import {openChatSocket} from './chat-websocket.js';
export {WebSocketFrames, clientFrame} from './chat-websocket.js';

export function openDouyinSocket(url,{headers={},signal,onMessage,onClose=()=>{}}) {
  url=new URL(url);
  if(url.protocol!=='wss:'||!/^webcast[\w-]*\.douyin\.com$/.test(url.hostname)||url.port||url.username||url.password)throw new Error('弹幕服务器地址无效。');
  return openChatSocket(url,{headers,signal,onMessage,onClose},douyinChatError);
}
