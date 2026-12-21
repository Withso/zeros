import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  WORKSPACE_CLIENT_PROTOCOL, acceptWorkspaceReply, type WorkspaceScope,
} from "@zeros/protocol/workspace-client";
import { messageWindow } from "../../apps/cloud-worker/src/sessions/chat-history";
import { closeZerosDb, setZerosDbPathForTesting } from "../../apps/desktop/src/engine/db";
import {
  upsertChatMessagesBulk, windowChatMessagesPage, windowOlderChatMessages,
} from "../../apps/desktop/src/engine/db/messages";

it("keeps the same opening and paging boundary through Local SQLite and the Cloud worker", () => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-window-"));
  const shared = {
    projectId: "project", repositoryId: "repo", workspaceId: crypto.randomUUID(), chatId: "chat",
    accessRevision: "r1", deviceId: "desktop",
  };
  const local = { ...shared, placement: "local", profileId: "local", owner: "personal", ownerId: "me", accountId: null } as const;
  const cloud = { ...shared, placement: "cloud", owner: "organization", ownerId: crypto.randomUUID(), accountId: "member" } as const;
  const opening = { kind: "text", msgId: "start", payload: '{"role":"user","text":"build"}', createdAt: 1 };
  const rows = [opening, ...Array.from({ length: 1003 }, (_, i) => ({
    kind: "tool", msgId: "call:" + i, payload: JSON.stringify({ id: i, output: "✓" }), createdAt: 2 + i,
  }))];
  function verify(scope: WorkspaceScope, window: unknown, beforeMsgId?: string) {
    const channel = { scope, connectionId: crypto.randomUUID(), requestId: crypto.randomUUID() };
    const reply = { ...channel, result: { method: "transcript", window } };
    const accepted = acceptWorkspaceReply({
      protocol: WORKSPACE_CLIENT_PROTOCOL, version: 1, scope, connectionId: channel.connectionId, capabilities: ["transcript"],
    }, { ...channel, method: "transcript", beforeMsgId, limit: 5 }, reply);
    expect(accepted).toEqual({ ok: true, value: reply.result });
  }
  try {
    setZerosDbPathForTesting(join(dir, "zeros.db"));
    upsertChatMessagesBulk(shared.chatId, rows);
    const latest = windowChatMessagesPage(shared.chatId, 5);
    const worker = messageWindow(rows, 5);
    expect(latest).toEqual({ turnOpening: opening, messages: rows.slice(-5) });
    expect(worker).toEqual(latest);
    verify(local, latest);
    verify(cloud, worker);
    const cursor = latest.messages[0]!.msgId;
    const older = { messages: windowOlderChatMessages(shared.chatId, 5, cursor) };
    const page = messageWindow(rows, 5, rows.findIndex(row => row.msgId === cursor) + 1);
    expect(older.messages).toEqual(rows.slice(-10, -5));
    expect(page).toEqual(older);
    verify(local, older, cursor);
    verify(cloud, page, cursor);
  } finally {
    closeZerosDb();
    setZerosDbPathForTesting(null);
    rmSync(dir, { recursive: true });
  }
});
