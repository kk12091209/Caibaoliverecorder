// The dispatcher and both transports have their own client maps. Each
// transport keeps its own teardown order, including any final XML flush.
export function assertChatSlot({closed, clients}, key) {
  if (closed || clients.has(key) || clients.size >= 64) throw Error('小红书弹幕服务暂时不可用。');
}

export async function closeChatClients(service) {
  service.closed = true;
  await Promise.all([...service.clients.keys()].map(key => service.stop(key)));
}
