"use strict";

async function confirmReadCycle(bridge, entry, folder, metrics) {
  const readStartedAt = performance.now();
  await bridge.readChats(entry);
  const pullSettled = metrics.pullSettled;
  const requestedAt = performance.now();
  let timer;
  try {
    return await new Promise(resolve => {
      timer = setTimeout(() => resolve(false), 3_000);
      metrics.pullSettled = function (startedAt, outcome, freshAt) {
        pullSettled.call(this, startedAt, outcome, freshAt);
        if (startedAt >= requestedAt && outcome === "applied" && freshAt?.get(folder) >= readStartedAt) resolve(true);
      };
      // Publish the completed read through the real chat snapshot subscription.
      bridge.changed(folder, ["chats"]);
    });
  } finally {
    clearTimeout(timer);
    metrics.pullSettled = pullSettled;
  }
}

async function p0Probe(action, value, readCycle) {
  const probeKey = Symbol.for("zeros.dev.acceptance.p0");
  if (action === "p0-stop") {
    globalThis[probeKey]?.stop();
    delete globalThis[probeKey];
    return true;
  }
  const { cloudWorkspaceKey, parseCloudScopedId } = await import("/apps/desktop/src/renderer/platform/bridge/cloud-workspace-key.ts");
  const { getActiveBridge } = await import("/apps/desktop/src/renderer/platform/bridge/active-bridge.ts");
  const { getActiveWorkspaceFolder } = await import("/apps/desktop/src/renderer/state/active-workspace-folder.ts");
  const { useWorkspaceStore, nextChatUpdatedAt } = await import("/apps/desktop/src/renderer/state/workspace-store.ts");
  const folder = cloudWorkspaceKey(value);
  const scoped = parseCloudScopedId(value.chatId);
  if (!scoped || cloudWorkspaceKey(scoped) !== folder) return null;
  const chat = useWorkspaceStore.getState().chats.find(row => row.folder === folder && row.id === value.chatId);
  if (!chat || getActiveWorkspaceFolder() !== folder) return null;
  const current = globalThis[probeKey];
  if (action === "p0-arm") {
    current?.stop();
    // The mirror metric counts before routing. The P0 harness counts requests at the workspace peer.
    const getClient = () => getActiveBridge()?.passivePeer?.(scoped)?.client;
    const client = getClient();
    if (client?.status !== "connected") return null;
    const request = client.request;
    const observer = { chatId: value.chatId, pushes: 0, valid: true, getClient, client, stop: () => {
      off();
      client.request = request;
    } };
    const off = client.onStatusChange(status => { if (status !== "connected") observer.valid = false; });
    client.request = function (message, options) {
      if (message.type === "WORKSPACE_REQUEST" && message.op === "chats.bulkUpsert" &&
          Array.isArray(message.params?.chats) && message.params.chats.some(row => row?.id === scoped.id)) observer.pushes++;
      return request.call(this, message, options);
    };
    globalThis[probeKey] = observer;
    return true;
  }
  const observing = current?.chatId === chat.id && current.valid && current.getClient() === current.client;
  if (action === "p0-reread" && observing) {
    const bridge = getActiveBridge();
    const entry = bridge?.passivePeer(scoped);
    if (entry?.client !== current.client) return null;
    const { chatSyncMetrics } = await import("/apps/desktop/src/renderer/state/chat-sync-metrics.ts");
    return readCycle(bridge, entry, folder, chatSyncMetrics);
  }
  if (action === "p0-snapshot")
    return { title: chat.title, effort: chat.effort, updatedAt: chat.updatedAt, nativeChatId: scoped.id,
      pushes: observing ? current.pushes : null };
  if (action !== "p0-edit" || !observing || !/^Dev p0 [ab] [a-f0-9]{16}$/.test(value.title) ||
      (value.effort !== undefined && !["high", "max"].includes(value.effort)))
    return null;
  // Exercise the same renderer store and chat engine mirror as the P0 harness.
  useWorkspaceStore.setState(state => ({ chats: state.chats.map(row => row.id === value.chatId && row.folder === folder
    ? { ...row, title: value.title, ...(value.effort ? { effort: value.effort } : {}), updatedAt: nextChatUpdatedAt(row) }
    : row) }));
  return true;
}

module.exports = { p0Probe, confirmReadCycle };
