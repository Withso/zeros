import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as shared from "@zeros/protocol/workspace-client";
import { threadToRow } from "../../renderer/state/chat-row-wire";
import { newChatId } from "../../renderer/state/chat-id";
import { dbReplaceAllChats, windowMessagesSnapshot, windowOlderMessages } from "../../renderer/features/agent/agent-history-client";
import { setActiveBridge } from "../../renderer/platform/bridge/active-bridge";
import { canonicalToolContent } from "../agents/adapters/shared/tool-content";
import { parseInboundBridgeWebSocketFrame } from "../../renderer/platform/bridge/runtime-client";
import { bridgePreviousMessageId, bridgeMessageWindowOlder, bridgeMessageWindowSnapshot, bridgeChatSnapshot } from "../../renderer/platform/bridge/workspace-bridge";
import { WorkspaceRuntimeClient } from "../../renderer/platform/bridge/workspace-runtime-client";
import { openZerosDb, setZerosDbPathForTesting } from "../db";
import { deleteChat, getChatLocation, setChatWorkspaceResolver } from "../db/chats";
import { queueStreamingChatMessages, upsertChatMessagesBulk, type PersistedMessage } from "../db/messages";
import { zerosDataDir, zerosDbPath } from "../db/paths";
import { projectForRoot } from "../db/projects";
import { closeState, getWorkspaceById, insertWorkspace, setStateRootForTesting } from "../git/state";
import { whenSeedingSettled } from "../git/worktree";
import { claimProfile, type ProfileOwnership } from "../profile-owner";
import type { TransportClient } from "../transport/types";
import type { EngineMessage } from "../types";
import type { WorkspaceService } from "../workspace/service";
import { ZerosEngine } from "../zeros-engine";
import { engineMessageJson } from "../transport/local";
import { CodexAppServerTranslator } from "../agents/adapters/codex/app-server-translator";
import type { LocalSessionUpdateBatcher } from "../agents/local-session-update-batcher";

let root: string, repo: string, writer: ProfileOwnership;
let desktop: WorkspaceRuntimeClient;
const engine = () => new ZerosEngine({ root: repo, port: 0, ownerBootId: writer.bootId }) as unknown as {
  workspace: WorkspaceService;
  router: { register(client: TransportClient): void };
  ownerAccountSub: string | null;
  dispatchMessage(message: EngineMessage, client: TransportClient): Promise<void>;
};
let app: ReturnType<typeof engine>;
function connect() {
  const open = vi.fn(async () => { throw new Error("unexpected Cloud admission"); });
  desktop = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
  const wire = desktop as unknown as { handleIncoming(message: EngineMessage): void };
  const client: TransportClient = {
    kind: "local", id: randomUUID(), close() {},
    send(message) { wire.handleIncoming(JSON.parse(JSON.stringify(message))); },
  };
  app.router.register(client);
  const calls = vi.fn((message: EngineMessage) => app.dispatchMessage(message, client));
  Object.assign(desktop, { handshakeReady: true, ws: {
    readyState: 1, send: (data: string) => void calls(JSON.parse(data)), close() {},
  } });
  setActiveBridge(desktop);
  return { calls, open, client };
}
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "zeros-history-owner-")));
  setStateRootForTesting(join(root, "state"));
  setZerosDbPathForTesting(zerosDbPath());
  writer = claimProfile(zerosDataDir(), "sidecar");
  repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial");
  app = engine();
  await app.workspace.handle("project.upsert", { repoRoot: repo, repoSlug: "fixture" });
});
afterEach(() => {
  setActiveBridge(null);
  desktop?.dispose();
  vi.restoreAllMocks();
  setChatWorkspaceResolver(null);
  closeState();
  writer.release();
  setStateRootForTesting(null);
  rmSync(root, { recursive: true, force: true });
});

async function checkout(previous?: { id: string; branch: string }) {
  const opts = { repoRoot: repo, repoSlug: "fixture" };
  const prepared = previous ? { workspaceId: previous.id, branch: previous.branch }
    : await app.workspace.handle("workspace.prepareCreate", opts) as { workspaceId: string; branch: string };
  await app.workspace.handle("workspace.create", { ...opts, preparedId: prepared.workspaceId, preparedBranch: prepared.branch });
  await whenSeedingSettled(prepared.workspaceId);
  return getWorkspaceById(prepared.workspaceId)!;
}
const message = (id: string) => ({
  msgId: id, createdAt: 1, kind: "text",
  payload: JSON.stringify({ id, createdAt: 1, kind: "text", role: "user", text: id }),
});
const save = (chats: { id: string; folder: string }[]) =>
  desktop.request({ type: "WORKSPACE_REQUEST", op: "chats.bulkUpsert", params: { chats } });

it("uses the engine's managed Local binding for populated desktop reads without another request", async () => {
  const a = await checkout(), b = await checkout();
  const { calls, open } = connect();
  const born = (folder: string) => threadToRow({
    id: newChatId(folder), folder, title: "Untitled", createdAt: 1, updatedAt: 1,
    agentId: null, agentName: null, model: null, permissionMode: "auto", effort: "high",
  });
  const first = born(a.path), second = born(b.path);
  await dbReplaceAllChats([first, second]);
  await dbReplaceAllChats([{ ...first, title: "Renamed" }, second]);
  expect(getChatLocation(first.id)?.workspaceId).toBe(a.id);
  upsertChatMessagesBulk(first.id, [message("one"), message("two")]);
  upsertChatMessagesBulk(second.id, [message("other")]);
  const opened = vi.spyOn(shared, "openWorkspaceReader");
  calls.mockClear();
  const pages = await Promise.all([windowMessagesSnapshot(first.id, 1), windowMessagesSnapshot(first.id, 1)]);
  expect(pages.map(page => page.messages.map(m => m.id))).toEqual([["two"], ["two"]]);
  expect((await windowOlderMessages(first.id, 1, "two")).map(m => m.id)).toEqual(["one"]);
  expect((await windowMessagesSnapshot(second.id, 1)).messages.map(m => m.id)).toEqual(["other"]);
  expect(calls.mock.calls.map(([input]) => (input as { op: string }).op)).toEqual(["messages.window", "messages.windowOlder", "messages.window"]);
  expect((await windowMessagesSnapshot(first.id, 2, 2)).messages.map(m => m.id)).toEqual(["one"]);
  expect(calls.mock.calls.at(-1)?.[0]).toMatchObject({ params: { before: 2, localTranscript: expect.any(String) } });
  expect(open).not.toHaveBeenCalled();
  const project = projectForRoot(repo)!;
  expect(opened.mock.calls.map(call => call[1])).toMatchObject([a, a, b].map(ws => ({
    placement: "local", owner: "personal", accountId: null, projectId: project.canonicalId,
    workspaceId: ws.canonicalId, chatId: ws === a ? first.id : second.id,
  })));
});

it("keeps stable identities across a writer restart and retires outstanding reads", async () => {
  const ws = await checkout();
  connect();
  const opened = vi.spyOn(shared, "openWorkspaceReader");
  await save([{ id: "chat", folder: ws.path }]);
  upsertChatMessagesBulk("chat", [message("saved")]);
  await windowMessagesSnapshot("chat", 1);
  expect(opened).toHaveBeenCalledOnce();
  const first = opened.mock.calls[0]![1];
  writer.release();
  await expect(windowMessagesSnapshot("chat", 1)).rejects.toThrow();
  await bridgeChatSnapshot(desktop);
  await expect(windowMessagesSnapshot("chat", 1)).rejects.toThrow();
  desktop.dispose();
  closeState();
  writer = claimProfile(zerosDataDir(), "sidecar");
  app = engine();
  connect();
  await bridgeChatSnapshot(desktop);
  expect((await windowMessagesSnapshot("chat", 1)).messages[0]?.id).toBe("saved");
  const next = opened.mock.calls.at(-1)![1];
  expect(next.accessRevision).not.toBe(first.accessRevision);
  expect(next).toEqual({ ...first, accessRevision: next.accessRevision });
  expect(opened).toHaveBeenCalledTimes(4);
  desktop.dispose();
  closeState();
  // An older writer has no temporary revision trigger, even on the same database.
  await app.workspace.handle("chats.upsert", { chat: { id: "chat", folder: ws.path } });
  connect();
  await bridgeChatSnapshot(desktop);
  expect(desktop.transcriptAccess("chat").authority).toBe("legacy");
  expect((await windowMessagesSnapshot("chat", 1)).messages[0]?.id).toBe("saved");
});

it("leaves primary, historical organization, relay, imported, buffered and revived chats on native history", async () => {
  const ws = await checkout(), org = await checkout();
  openZerosDb().prepare("UPDATE workspaces SET organization_id = 'legacy' WHERE id = ?").run(org.id);
  connect();
  const local = (id: string, folder = ws.path) => ({ id, folder });
  const relay = local("relay");
  await app.workspace.handle("chats.upsert", { chat: relay }, { remote: true });
  upsertChatMessagesBulk("orphan", [message("old")]);
  queueStreamingChatMessages("stream", [message("streamed")]);
  const rows = [local("primary", repo), local("org", org.path), relay, local("orphan"), local("stream"),
    local("duplicate"), local("duplicate"), local("new")];
  await save(rows);
  expect(desktop.transcriptAccess("new").authority).not.toBe("legacy");
  deleteChat("new");
  await save(rows);
  await bridgeChatSnapshot(desktop);
  for (const { id } of rows) expect(desktop.transcriptAccess(id).authority).toBe("legacy");
  expect((await windowMessagesSnapshot("orphan", 2)).messages[0]?.id).toBe("old");
  expect((await windowMessagesSnapshot("stream", 2)).messages[0]?.id).toBe("streamed");
});

it.each(["alias", "nested project", "writer", "account", "owner", "move", "detach"])(
  "discards the held page after a change of %s without retrying", async change => {
    const ws = await checkout();
    const { calls, open } = connect();
    const chat = { id: "chat", folder: ws.path };
    await save([chat]);
    upsertChatMessagesBulk(chat.id, [message("saved")]);
    const read = app.workspace.handle.bind(app.workspace);
    vi.spyOn(app.workspace, "handle").mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      if (change === "alias") {
        const alias = join(root, "alias");
        symlinkSync(ws.path, alias, "dir");
        insertWorkspace({ ...ws, id: "other", repoSlug: "alias", path: alias, canonicalId: undefined, number: null });
      }
      if (change === "nested project") await read("project.upsert", { repoRoot: join(ws.path, "module") });
      if (change === "writer") writer.release();
      if (change === "account") app.ownerAccountSub = "another";
      if (change === "owner") openZerosDb().prepare("UPDATE workspaces SET organization_id = 'changed' WHERE id = ?").run(ws.id);
      if (change === "move") {
        await read("chats.upsert", { chat: { ...chat, folder: repo } });
        await read("chats.upsert", { chat });
      }
      if (change === "detach") setActiveBridge(null);
      return result;
    });
    calls.mockClear();
    await expect(windowMessagesSnapshot(chat.id, 1)).rejects.toThrow();
    expect(calls).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    if (change === "account") {
      await bridgeChatSnapshot(desktop);
      expect((await windowMessagesSnapshot("chat", 1)).messages[0]?.id).toBe("saved");
    }
  });

it("rolls back chat creation with its binding and never accepts a receipt from another chat", async () => {
  const ws = await checkout();
  const { calls, client } = connect();
  const db = openZerosDb();
  const chats = ["left", "right"].map(id => ({ id, folder: ws.path }));
  db.exec(`CREATE TEMP TRIGGER deny_binding BEFORE INSERT ON settings
    WHEN NEW.key = 'local.chat-binding.v1.right' BEGIN SELECT RAISE(ABORT, 'binding refused'); END`);
  await expect(save(chats)).rejects.toThrow();
  expect(getChatLocation("left")).toBeNull();
  expect(getChatLocation("right")).toBeNull();
  db.exec("DROP TRIGGER deny_binding");
  await save(chats);
  upsertChatMessagesBulk("left", [message("saved")]);
  const other = desktop.transcriptAccess("right").authority;
  if (other === "legacy") throw new Error("missing binding");
  const send = client.send.bind(client);
  vi.spyOn(client, "send").mockImplementationOnce(reply => {
    if (reply.type === "WORKSPACE_RESPONSE")
      reply.result = { ...reply.result as object, localTranscript: other.scope()?.accessRevision };
    send(reply);
  });
  calls.mockClear();
  await expect(windowMessagesSnapshot("left", 1)).rejects.toThrow();
  expect(calls).toHaveBeenCalledOnce();
  expect((await windowMessagesSnapshot("left", 1)).messages[0]?.id).toBe("saved");
});

it("cannot transfer a chat to a recreated checkout with the same ID, path and branch", async () => {
  const first = await checkout();
  connect();
  const chat = { id: "saved", folder: first.path };
  await save([chat]);
  upsertChatMessagesBulk(chat.id, [message("original")]);
  expect(desktop.transcriptAccess(chat.id).authority).not.toBe("legacy");
  await app.workspace.handle("workspace.delete", { workspaceId: first.id, includeBranch: true, keepChats: [chat.id] });
  const next = await checkout(first);
  expect(next.path).toBe(first.path);
  expect(next.canonicalId).not.toBe(first.canonicalId);
  await expect(windowMessagesSnapshot(chat.id, 1)).rejects.toThrow();
  await save([chat, { id: "fresh", folder: next.path }]);
  expect(desktop.transcriptAccess(chat.id).authority).toBe("legacy");
  expect(desktop.transcriptAccess("fresh").authority).not.toBe("legacy");
  expect((await windowMessagesSnapshot(chat.id, 1)).messages[0]?.id).toBe("original");
});

const text = (id: string, body: string): PersistedMessage => ({ msgId: id, kind: "text", createdAt: 5,
  payload: JSON.stringify({ id, createdAt: 5, kind: "text", role: "user", text: body }) });

describe("Local transcript pages across the desktop frame limit", () => {
  let calls: string[];
  let change: (() => void) | undefined;
  beforeEach(async () => {
    const ws = await checkout();
    const { client } = connect();
    await save([{ id: "chat", folder: ws.path }]);
    calls = [];
    change = undefined;
    // Keep the socket fake but enforce the real renderer's frame limit.
    const incoming = desktop as unknown as { handleIncoming(message: EngineMessage): void };
    client.send = message => {
      const raw = JSON.stringify(message);
      const response = parseInboundBridgeWebSocketFrame(raw);
      if (!response) throw new Error("Frame rejected at " + Buffer.byteLength(raw) + " bytes");
      if (response.type === "WORKSPACE_RESPONSE") {
        calls.push(response.op);
        if (response.op === "messages.rowPart" && change) { change(); change = undefined; }
      }
      incoming.handleIncoming(response as EngineMessage);
    };
  });

  async function checkPages(expected: PersistedMessage[], newest: PersistedMessage[]) {
    const rows = [...newest];
    for (let page = 0; page <= expected.length; page++) {
      const older = await bridgeMessageWindowOlder(desktop, "chat", 200, rows[0]!.msgId);
      if (!older.length) break;
      rows.unshift(...older);
    }
    expect(rows.map(row => row.msgId)).toEqual(expected.map(row => row.msgId));
    // Keep megabytes of base64 out of assertion diffs.
    expect(rows.every((row, index) => row.payload === expected[index]!.payload)).toBe(true);
  }

  it("opens a 30 MB chat once, leaving older pages for scrolling", async () => {
    const rows = Array.from({ length: 60 }, (_, index) => text(String(index), "a".repeat(500_000)));
    upsertChatMessagesBulk("chat", rows);
    const latest = await bridgeMessageWindowSnapshot(desktop, "chat", 200);
    expect(calls).toEqual(["messages.window"]);
    expect(latest.messages.length).toBeLessThan(rows.length);
    expect(latest.messages.at(-1)?.msgId).toBe("59");
    await checkPages(rows, latest.messages);
  });

  it("keeps the opening prompt across a turn with 32 inline 400 KiB tool pictures", async () => {
    const content = canonicalToolContent([{ type: "image", mimeType: "image/png", data: Buffer.alloc(400 * 1024, 1).toString("base64") }]);
    const rows = [text("prompt", "Inspect these"), ...Array.from({ length: 32 }, (_, index) => ({
      msgId: String(index), kind: "tool_call", createdAt: 6, payload: JSON.stringify({ id: String(index), kind: "tool_call", content }),
    }))];
    upsertChatMessagesBulk("chat", rows);
    const latest = await bridgeMessageWindowSnapshot(desktop, "chat", 1);
    expect(latest.turnOpening?.msgId).toBe("prompt");
    expect(latest.messages[0]?.msgId).not.toBe("prompt");
    await checkPages(rows, latest.messages);
  });

  it("restores an oversized opening prompt and a short answer before the chat sees them", async () => {
    const question = "🟩".repeat(4_300_000);
    upsertChatMessagesBulk("chat", [text("prompt", question), { ...message("answer"),
      payload: JSON.stringify({ id: "answer", kind: "text", role: "agent", text: "Here", createdAt: 6 }) }]);
    const page = await windowMessagesSnapshot("chat", 1);
    expect(page.messages.map(row => row.id)).toEqual(["answer"]);
    expect(page.leadingPrompt?.id).toBe("prompt");
    expect(page.leadingPrompt?.kind === "text" && page.leadingPrompt.text === question).toBe(true);
    expect(calls).toContain("messages.rowPart");
  });

  it("reads a single oversize message once in full and restarts when it changes between pieces", async () => {
    const rows = [text("first", "Hello"), text("big", "a".repeat(17 * 1024 * 1024))];
    upsertChatMessagesBulk("chat", rows);
    change = () => {
      rows[1] = text("big", "b".repeat(17 * 1024 * 1024));
      upsertChatMessagesBulk("chat", [rows[1]!]);
    };
    const latest = await bridgeMessageWindowSnapshot(desktop, "chat", 200);
    expect(calls.filter(op => op === "messages.window")).toHaveLength(2);
    expect(latest.messages.map(row => row.msgId)).toEqual(["big"]);
    await checkPages(rows, latest.messages);
    rows.push(text("last", "Goodbye"));
    upsertChatMessagesBulk("chat", [rows.at(-1)!]);
    const last = await bridgeMessageWindowSnapshot(desktop, "chat", 200);
    expect(last.messages.map(row => row.msgId)).toEqual(["last"]);
    calls = [];
    expect(await bridgePreviousMessageId(desktop, "chat", "last")).toBe("big");
    expect(calls).toEqual(["messages.windowOlder"]);
    await checkPages(rows, last.messages);
  });
});

describe("live Local tool results during a running turn", () => {
  async function stream(type: "dynamicToolCall" | "mcpToolCall" | "commandExecution", mib: number) {
    const ws = await checkout();
    if (type === "commandExecution") {
      openZerosDb().prepare("UPDATE workspaces SET organization_id = 'team' WHERE id = ?").run(ws.id);
    }
    const { client, calls } = connect();
    await save([{ id: "chat", folder: ws.path }]);
    const running = app as unknown as { sessionChat: Map<string, string>; sessionUpdateBatcher: LocalSessionUpdateBatcher };
    running.sessionChat.set("run", "chat");
    const translator = new CodexAppServerTranslator({
      sessionId: "run", onLog() {}, onUnknown() {},
      emit: notification => running.sessionUpdateBatcher.push("codex", notification),
    });
    const updates: import("../../../shared/local-tool-output").LocalToolFrame[] = [];
    const incoming = desktop as unknown as { handleIncoming(message: EngineMessage): void };
    client.send = message => {
      const frame = engineMessageJson(message);
      const parsed = parseInboundBridgeWebSocketFrame(frame);
      if (!parsed) throw new Error(`Window rejected ${Buffer.byteLength(frame)} bytes`);
      if (parsed.type === "AGENT_SESSION_UPDATE") updates.push(parsed);
      incoming.handleIncoming(parsed as EngineMessage);
    };
    const item = { type, id: "tool", namespace: "workspace", server: "reports", tool: "inspect", arguments: {},
      command: "inspect", commandActions: [] };
    const data = type === "commandExecution" ? "a".repeat(mib * 1024 * 1024) : Buffer.alloc(mib * 1024 * 1024).toString("base64");
    translator.handle("item/started", { threadId: "thread", turnId: "turn", item: { ...item, status: "inProgress" } });
    translator.handle("item/completed", { threadId: "thread", turnId: "turn", item: {
      ...item, status: "completed", success: true,
      ...(type === "dynamicToolCall"
        ? { contentItems: [{ type: "inputImage", imageUrl: "data:image/png;base64," + data, detail: "high" }] }
        : type === "commandExecution" ? { aggregatedOutput: data, exitCode: 0 }
          : { result: { content: [{ type: "image", mimeType: "image/png", data }] } }),
    } });
    expect(updates).toHaveLength(2);
    const update = updates[1].notification.update;
    if (update.sessionUpdate !== "tool_call_update") throw new Error("Expected tool completion");
    expect(update.status).toBe("completed");
    return { update, data, calls, result: updates[1].localToolResult };
  }

  it("delivers a dynamic tool image once and restores its raw metadata without a history read", async () => {
    const { update, data, calls } = await stream("dynamicToolCall", 6);
    const block = update.content?.[0];
    expect(block?.type === "content" && block.content.type === "image" && block.content.data === data).toBe(true);
    const raw = (update.rawOutput as { imageUrl: string; detail: string }[])[0];
    expect(raw.detail).toBe("high");
    expect(raw.imageUrl === "data:image/png;base64," + data).toBe(true);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("finds an organization Local result even after a later row fills the newest page", async () => {
    const { update, data, result } = await stream("commandExecution", 17);
    expect(result).toBe(`tool-${update.toolCallId}`);
    upsertChatMessagesBulk("chat", [message("later")]);
    const messageRow = await desktop.readLocalTool("chat", update.toolCallId);
    const raw = messageRow.rawOutput as { output: string; exitCode: number };
    expect(raw.output === data).toBe(true);
    expect(raw.exitCode).toBe(0);
    expect(messageRow.status).toBe("completed");
  });

  it("can read a finished MCP result before the next turn or an idle history read", async () => {
    const { update, data, calls, result } = await stream("mcpToolCall", 12);
    expect(result).toBe(`tool-${update.toolCallId}`);
    const message = await desktop.readLocalTool("chat", update.toolCallId);
    expect(message.status).toBe("completed");
    const block = message.content?.[0];
    expect(block?.type === "content" && block.content.type === "image" && block.content.data === data).toBe(true);
    expect((message.rawOutput as { content: { mimeType: string }[] }).content[0].mimeType).toBe("image/png");
    expect(calls.mock.calls.some(([call]) => call.type === "WORKSPACE_REQUEST" && call.op === "messages.rowPart")).toBe(true);
  });
});
