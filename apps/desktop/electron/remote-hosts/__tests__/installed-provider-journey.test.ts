import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { expect, it, vi } from "vitest";
import { openCodeRuntime } from "../../../src/engine/agents/adapters/opencode/runtime";
import { trustedExecutable } from "../../../src/engine/host/trusted-executable";
import { RemoteHostBridge } from "../../../src/renderer/platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../../src/renderer/platform/bridge/remote-router";
import { RemoteHostsService, type RemoteHostsEvent } from "../service";
import { fixtureSealing, socketCarrier, SSH, SSH_PIN, testController } from "./controller-fixtures";
import { installedDirectHost } from "./installed-direct-host";
import { waitConfirmed } from "./journey";

type Host = Awaited<ReturnType<typeof installedDirectHost>>;
const caller = { contents: 7, document: 1, appWindow: true };

const codexLogin = (home: string) => String.raw`
if (process.argv[2] !== "--version" && process.env.HOME !== ${JSON.stringify(home)}) process.exit(2);
const args = process.argv.slice(2).join(" ");
if (args === "--version") console.log("codex-cli 0.175.0");
else if (args === "login status") {
  console.error("Not logged in");
  process.exitCode = 1;
} else if (args === "login --device-auth") {
  process.stdout.write("Waiting in test terminal");
  process.stdin.resume();
} else if (args === "app-server") {
  const input = require("node:readline").createInterface({ input: process.stdin });
  input.on("line", line => {
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    const result = method === "account/login/start" ? {
      type: "chatgptDeviceCode", loginId: "fixture", verificationUrl: "https://auth.openai.com/codex/device", userCode: "TEST-ONLY",
    } : method === "account/login/cancel" ? { status: "canceled" } : {};
    console.log(JSON.stringify({ id, result }));
  });
} else process.exitCode = 2;
`;

async function installFixture({ folder, node }: Host) {
  const bin = join(folder, ".local", "bin");
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const interpreter = realpathSync(node);
  expect(interpreter).not.toMatch(/\s/);
  expect(await trustedExecutable(interpreter, "node")).toBe(true);
  copyFileSync("apps/desktop/src/engine/agents/adapters/acp/__tests__/fake-agent.mjs", join(bin, "fixture.mjs"));
  // Inventory probes every provider, including standard folders outside the disposable HOME.
  for (const name of ["claude", "codex", "cursor-agent", "agy", "opencode"]) {
    const file = join(bin, name);
    writeFileSync(file, name === "opencode" ? `#!${interpreter}
if (process.argv[2] !== "--version" && process.env.HOME !== ${JSON.stringify(folder)}) process.exit(2);
switch (process.argv.slice(2).join(" ")) {
  case "--version": console.log("${openCodeRuntime.version}"); break;
  case "auth list --format json --standalone":
    console.log(JSON.stringify([{ id: "fixture", connections: [{ type: "credential", method: "key" }] }]));
    break;
  case "acp":
    process.env.FIXTURE_AUDIT = "1";
    process.env.FIXTURE_CAPTURE_PROMPT = "1";
    import("./fixture.mjs");
    break;
  default: process.exit(2);
}
` : name === "codex" ? `#!${interpreter}\n${codexLogin(folder)}` : "#!/bin/sh\nexit 1\n", { flag: "wx", mode: 0o700 });
    expect(await trustedExecutable(file, name)).toBe(true);
  }
}

async function paired(host: Host, cleanup: (() => void)[], name: string, capabilities: string, ownWorkspaces = false) {
  const { hostId, controllerSocket } = JSON.parse(host.cli("host", "status", "--json")) as { hostId: string; controllerSocket: string };
  const identity = { account: name, session: "test" };
  // The installed host admits each controller on its private socket without an SSH daemon.
  const sealing = fixtureSealing();
  /** The desktop app started on this device's own folder. */
  const start = async () => {
    const { controller } = await testController(socketCarrier(() => controllerSocket), {
      dir: join(host.staging, name), account: name, sealing, timeoutMs: 15_000,
    });
    const events: RemoteHostsEvent[] = [];
    const app = new RemoteHostsService({
      identity: () => identity, authorizer: { entitled: who => who.account === name },
      controller: account => account === name ? controller : null,
      emit: (_, event) => { events.push(event); bridge.apply(event); },
    });
    const bridge = new RemoteHostBridge({
      active: () => true,
      commands: {
        list: async () => app.hosts(caller),
        connect: id => app.connect(caller, id),
        disconnect: async id => app.disconnect(caller, id),
        open: (...args) => app.openWorkspace(caller, ...args),
        operations: id => app.read(caller, id, "session.operations", undefined, {}),
        read: (...args) => app.read(caller, ...args),
        operate: (...args) => app.operate(caller, ...args),
        checkStatus: (...args) => app.checkStatus(caller, ...args),
        retry: (...args) => app.retry(caller, ...args),
        resync: id => app.resync(caller, id),
        pending: id => app.pending(caller, id),
        uncertain: async id => app.uncertain(caller, id),
        dismiss: async (...args) => app.dismiss(caller, ...args),
        prompts: async (...args) => app.devicePrompts(caller, ...args),
        history: async action => action.do === "keep" ? app.keepHistory(caller, action.on) : action.do === "clear" ? app.clearHistory(caller)
          : action.do === "state" ? app.historyState(caller) : action.do === "list" ? app.savedChats(caller) : action.do === "read" ? app.savedHistory(caller, action) : app.saveHistory(caller, action, action, action.page, action.names),
        answer: async () => { throw new Error("Unexpected permission request"); },
      },
    });
    cleanup.push(() => { bridge.close(); app.contentsEnded(caller.contents); });
    expect(app.setEnabled(caller, true)).toEqual({ enabled: true });
    return { app, bridge, events };
  };
  const { app, bridge, events } = await start();
  const { pairingId } = app.startPairing(caller, { controllerName: name, ssh: SSH, sshPin: SSH_PIN });
  expect(pairingId).toBeTruthy();
  const code = () => {
    const notice = events.find(e => e.kind === "pairing" && e.pairingId === pairingId && e.progress.step === "confirm-code");
    return notice?.kind === "pairing" && notice.progress.step === "confirm-code" ? notice.progress.code.code : undefined;
  };
  await expect.poll(code, { timeout: 10_000 }).toBeTruthy();
  expect(app.answerPairing(caller, pairingId!, true)).toEqual({ ok: true });
  await waitConfirmed(host.profile);
  const args = ["connect", code()!, ...(ownWorkspaces ? ["--own-workspaces"] : [])];
  const approval = host.terminal(args, [["Capabilities for web", capabilities], ["Type yes to approve", "yes"]]);
  expect(await approval.exit).toBe(0);
  await expect.poll(() => app.hosts(caller).hosts[0]?.hostId, { timeout: 10_000 }).toBe(hostId);
  await bridge.refresh();
  expect(await bridge.connect(hostId)).toMatchObject({ ok: true });
  expect(app.hosts(caller).hosts[0]?.grant.repositories).toEqual({ web: capabilities.split(" ") });
  return { bridge, hostId, app, start };
}

// macOS also probes the login Keychain, which changing HOME does not isolate.
it.runIf(process.platform === "linux" && process.env.ZEROS_TEST_INSTALLED_LOCAL === "1")(
  "creates through the desktop bridge with a synthetic ACP provider on the installed host and restores its history", async () => {
    const host = await installedDirectHost();
    const cleanup: (() => void)[] = [];
    try {
      await installFixture(host);
      writeFileSync(join(host.repo, "calls.jsonl"), "", { flag: "wx" });
      host.git("add", "calls.jsonl");
      host.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "track fixture audit");
      const { bridge, hostId, app, start } = await paired(host, cleanup, "Owner", "read edit create-workspace run-agent terminal");
      const limited = await paired(host, cleanup, "Limited", "read edit create-workspace run-agent");
      // The draft store's type graph includes browser components. Keep it in the renderer test program.
      const { createOnInstalledHost, readOnInstalledHost } = await vi.importActual<{
        readOnInstalledHost(bridge: RemoteHostBridge, folder: string, chat: string): Promise<{ seeds: unknown[]; summaries: unknown[] }>;
        createOnInstalledHost(owner: RemoteHostBridge, limited: RemoteHostBridge, hostId: string, marker: string, worktrees: () => number):
          Promise<{ workspaceId: string; chatId: string; turnId: string }>;
      }>("../../../src/renderer/features/remote-hosts/__tests__/remote-create-journey");
      const id = randomUUID();
      const marker = id + "🌐".repeat((100_000 - id.length) / 4);
      expect(Buffer.byteLength(marker)).toBe(100_000);
      const { workspaceId, chatId, turnId } = await createOnInstalledHost(bridge, limited.bridge, hostId, marker,
        () => host.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length ?? 0);
      const workspaces = await bridge.workspaces(hostId);
      expect(workspaces).toMatchObject([{ workspaceId, repository: { repositoryId: "web" } }]);
      const key = workspaces[0]!.key;
      const target = { kind: "workspace" as const, hostId, workspaceId };
      const chatKey = remoteScopedId(target, chatId);
      const live = () => bridge.content(hostId)?.live[turnId];
      await expect.poll(() => live()?.done, { timeout: 20_000 }).toBe("end_turn");
      const update = { sessionUpdate: "agent_message_chunk", text: "Hello" };
      expect(live()).toMatchObject({ workspaceId, chatId, text: "Hello", updates: [update] });
      const chats = await bridge.chats(key);
      expect(chats).toMatchObject([{ key: chatKey, chatId, title: "Synthetic turn", agentId: "opencode" }]);
      const history = () => bridge.messages(chatKey);
      const before = await history();
      expect(before.entries).toMatchObject([
        { turnId, kind: "user", text: marker }, { turnId, kind: "update", update }, { turnId, kind: "done", stopReason: "end_turn" },
      ]);
      const tail = await bridge.messages(chatKey, { limit: 2 });
      expect(tail).toEqual({ key: chatKey, entries: before.entries.slice(1), hasOlder: true });
      expect(await bridge.messages(chatKey, { before: tail.entries[0]!.seq, limit: 2 })).toEqual({
        key: chatKey, entries: before.entries.slice(0, 1), hasOlder: false,
      });
      // The raw host pages by seq. Only the portable reader accepts a qualified beforeMsgId.
      expect(await app.read(caller, hostId, "messages.windowOlder", target, { chatId, beforeMsgId: "2", limit: 2 }))
        .toEqual({ ok: false, reason: "not-available" });
      const panel = async (op: string, params: object) => (await bridge.request({ type: "WORKSPACE_REQUEST", op, params })).result;
      expect(await panel("file.tree", { workspaceId: key })).toMatchObject({ files: expect.arrayContaining(["calls.jsonl"]) });
      expect(await panel("file.read", { workspaceId: key, path: "calls.jsonl" })).toMatchObject({ kind: "text", content: expect.stringContaining("session/prompt") });
      expect(await panel("file.read", { workspaceId: key, path: "missing.ts" })).toMatchObject({ kind: "error" });
      expect(await panel("git.status", { workspaceId: key })).toMatchObject({ staged: [], unstaged: [{ path: "calls.jsonl", status: "modified" }], conflictState: null });
      expect(await panel("git.diff", { workspaceId: key, mode: "worktree-vs-head", filePath: "calls.jsonl" })).toMatchObject({ patch: expect.stringContaining("+++ b/calls.jsonl") });
      expect(await panel("messages.window", { chatId: chatKey, limit: 50 })).toMatchObject({ messages: before.entries.slice(0, 2).map(({ seq }) => ({
        msgId: [hostId, workspaceId, 1, chatId, seq].join(":"), kind: "text",
      })) });
      await expect(panel("file.tree", { workspaceId: `${key}/src` })).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
      await expect(limited.bridge.request({ type: "WORKSPACE_REQUEST", op: "file.tree", params: { workspaceId: key } })).rejects.toMatchObject({ reason: "unknown-workspace" });
      const metadata = await readOnInstalledHost(bridge, key, chatKey);
      expect(metadata.seeds).toEqual([
        { chatId: chatKey, messageId: [hostId, workspaceId, 1, chatId, before.entries[0]!.seq].join(":"), prompt: marker, answered: true },
      ]);
      expect(metadata.summaries).toEqual([{
        chatId: chatKey, title: "Synthetic turn", folder: key, summary: marker, agentId: "opencode",
        agentName: null, summaryAt: 0, userMessageCount: 1, lastMessageAt: before.entries.at(-1)!.recordedAt,
      }]);
      for (const [operation, params] of [
        ["chats.titleSeeds", { chatIds: [chatId], workspaceId }],
        ["chats.summariesForFolder", { folder: key }],
      ] as const) {
        expect(await app.read(caller, hostId, operation, target, params), operation).toEqual({ ok: false, reason: "invalid-params" });
      }
      expect(await app.read(caller, hostId, "messages.search", target, { query: id, folder: key }))
        .toEqual({ ok: false, reason: "invalid-params" });
      const first = before.entries[0]!;
      if (first.kind !== "user") throw new Error("Expected a user message");
      expect(first.sender).toMatchObject({ accountId: null, controllerId: expect.any(String), operationId: expect.any(String) });
      const found = await bridge.searchMessages(key, id);
      expect(found).toEqual({
        key, bindingGeneration: 1, incomplete: false, truncated: false,
        hits: [{ key: chatKey, seq: before.entries[0]!.seq, recordedAt: first.recordedAt, text: marker, sender: first.sender }],
      });
      await expect(limited.bridge.searchMessages(key, "hello")).rejects.toMatchObject({ reason: "unknown-workspace" });
      expect(await limited.bridge.workspaces(hostId)).toMatchObject([{ workspaceId, key }]);
      expect(await limited.bridge.searchMessages(key, "hello")).toMatchObject({
        hits: [{ key: chatKey, seq: before.entries[1]!.seq, text: "Hello" }],
      });
      const denied = await limited.bridge.operate(target, "AGENT_PROMPT", { chatId, prompt: "denied" });
      expect(denied).toMatchObject({ ok: false, reason: "capability-not-granted" });
      expect(limited.app.uncertain(caller, hostId)).toMatchObject({ result: { sends: [] } });
      expect(await app.read(caller, hostId, "chats.queue", target, { chatId })).toMatchObject({ ok: true, result: { waiting: [] } });
      expect(await history()).toEqual(before);
      const audit = async (from = bridge) => {
        const result = await from.checkout(key, "checkout.read", { path: "calls.jsonl", encoding: "base64" });
        if (!("base64" in result)) throw new Error("Expected the fixture audit");
        return Buffer.from(result.base64, "base64").toString("utf8").trim().split("\n").map(line => JSON.parse(line));
      };
      const prompts = async (from = bridge) => (await audit(from)).filter(entry => entry.method === "session/prompt");
      const sent = await prompts();
      expect(sent).toHaveLength(1);
      expect(sent[0].wirePrompt).toContainEqual({ type: "text", text: marker });
      expect(readFileSync(join(host.repo, "calls.jsonl"), "utf8")).toBe("");

      const scoped = await paired(host, cleanup, "Scoped", "read edit create-workspace run-agent terminal", true);
      expect(await scoped.bridge.workspaces(hostId)).toEqual([]);
      expect(await scoped.app.read(caller, hostId, "messages.window", target, { chatId })).toEqual({ ok: false, reason: "unknown-workspace" });
      await expect(scoped.bridge.searchMessages(key, id)).rejects.toMatchObject({ reason: "unknown-workspace" });
      const created = await scoped.bridge.operate({ kind: "repository", hostId, repositoryId: "web" }, "workspace.create", { agentId: "opencode" });
      const rows = await scoped.bridge.workspaces(hostId);
      expect(rows).toHaveLength(1);
      const other = rows[0]!;
      expect(created).toMatchObject({ ok: true, result: { workspaceId: other.workspaceId } });
      expect(other.workspaceId).not.toBe(workspaceId);
      const destination = { kind: "workspace" as const, hostId, workspaceId: other.workspaceId };
      const chat = { chatId: randomUUID(), title: "Scoped turn", agentId: "opencode" };
      const otherKey = remoteScopedId(destination, chat.chatId);
      expect(await scoped.bridge.operate(destination, "chats.upsert", { chat })).toMatchObject({ ok: true });
      const shown = async () => ((await scoped.bridge.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: otherKey, limit: 50 } })).result as {
        messages: { msgId: string }[] }).messages.map(message => message.msgId);
      expect(await shown()).toEqual([]);
      const prompt = randomUUID();
      const started = await scoped.bridge.operate(destination, "AGENT_PROMPT", { chatId: chat.chatId, prompt });
      expect(started.ok).toBe(true);
      await expect.poll(async () => (await scoped.bridge.messages(otherKey)).entries.at(-1)?.kind, { timeout: 20_000 }).toBe("done");
      const transcript = await scoped.bridge.messages(otherKey);
      const historyReads = vi.spyOn(scoped.app, "read");
      const rowIds = transcript.entries.slice(0, 2).map(({ seq }) => [hostId, other.workspaceId, 1, chat.chatId, seq].join(":"));
      await expect.poll(shown).toEqual(rowIds);
      historyReads.mockClear();
      expect(await shown()).toEqual(rowIds);
      expect(historyReads).not.toHaveBeenCalled();
      historyReads.mockRestore();
      expect((await scoped.app.read(caller, hostId, "session.operations", undefined, {})).result)
        .toMatchObject({ operations: expect.arrayContaining([{ operation: "messages.window", revision: 1, state: "available" }]) });
      const otherTurn = transcript.entries[0]!.turnId;
      expect(started.result).toMatchObject({ turnId: otherTurn });
      expect(otherTurn).not.toBe(turnId);
      expect(transcript.entries).toMatchObject([
        { turnId: otherTurn, kind: "user", text: prompt }, { turnId: otherTurn, kind: "update", update },
        { turnId: otherTurn, kind: "done", stopReason: "end_turn" },
      ]);
      await expect(readOnInstalledHost(scoped.bridge, key, chatKey)).rejects.toMatchObject({ reason: "unknown-workspace" });
      expect(await readOnInstalledHost(scoped.bridge, other.key, otherKey)).toMatchObject({
        seeds: [{ chatId: otherKey, prompt }], summaries: [{ chatId: otherKey, summary: prompt }],
      });
      expect(await scoped.app.read(caller, hostId, "chats.titleSeeds", destination, { chatIds: [chatId] }))
        .toEqual({ ok: false, reason: "invalid-request" });
      expect(await scoped.bridge.searchMessages(other.key, id)).toMatchObject({ hits: [] });
      expect(await scoped.bridge.searchMessages(other.key, prompt)).toMatchObject({ hits: [{ key: otherKey, text: prompt }] });
      expect(await bridge.searchMessages(key, prompt)).toMatchObject({ hits: [] });
      expect(await scoped.bridge.chats(other.key)).toMatchObject([{ key: otherKey, ...chat }]);
      expect(await scoped.app.read(caller, hostId, "messages.window", destination, { chatId })).toEqual({ ok: false, reason: "invalid-request" });
      expect(await bridge.chats(key)).toEqual(chats);
      expect(await history()).toEqual(before);

      const peer = await paired(host, cleanup, "Peer", "read edit run-agent terminal");
      expect(await peer.bridge.workspaces(hostId)).toEqual(expect.arrayContaining([expect.objectContaining({ key })]));
      const provider = { provider: "codex" };
      expect(await limited.bridge.operate(target, "AGENT_SIGN_IN_LINK", provider))
        .toMatchObject({ ok: false, reason: "capability-not-granted" });
      const link = await bridge.operate(target, "AGENT_SIGN_IN_LINK", provider);
      expect(link).toMatchObject({ ok: true, result: { signInId: expect.any(String) } });
      const { signInId } = link.result as { signInId: string };
      const state = () => app.read(caller, hostId, "agents.signIn", target, { signInId });
      await expect.poll(async () => {
        const value = (await state()).result as { state?: string; link?: { code?: string } };
        return value?.state === "waiting" && value.link?.code === "TEST-ONLY";
      }, { timeout: 10_000 }).toBe(true);
      for (const [device, dest] of [[scoped, destination], [peer, target]] as const) {
        expect(await device.app.read(caller, hostId, "agents.signIn", dest, { signInId }))
          .toEqual({ ok: true, result: { state: "ended", outcome: null } });
        expect(await device.bridge.operate(dest, "AGENT_SIGN_IN_CANCEL", { signInId }))
          .toMatchObject({ ok: true, result: { cancelled: false } });
      }
      expect(await bridge.operate(target, "AGENT_SIGN_IN_CANCEL", { signInId }))
        .toMatchObject({ ok: true, result: { cancelled: true } });
      await expect.poll(state, { timeout: 15_000 }).toEqual({ ok: true, result: { state: "ended", outcome: "signed-out" } });
      const login = await bridge.operate(target, "AGENT_SIGN_IN", { ...provider, cols: 80, rows: 24 });
      expect(login).toMatchObject({ ok: true, result: { terminalId: expect.any(String) } });
      const { terminalId } = login.result as { terminalId: string };
      await expect.poll(() => bridge.terminal(key, { terminalId }), { timeout: 10_000 })
        .toMatchObject({ output: expect.stringContaining("Waiting in test terminal") });
      // The CLI runs without --terminal. Only the initiating controller can use the login terminal by ID.
      await expect(bridge.terminal(key, {})).rejects.toMatchObject({ code: "REMOTE_REFUSED" });
      await expect(scoped.bridge.terminal(other.key, { terminalId })).rejects.toMatchObject({ code: "REMOTE_REFUSED" });
      await expect(peer.bridge.terminal(key, { terminalId })).rejects.toMatchObject({ code: "REMOTE_REFUSED" });
      expect(await peer.bridge.operate(target, "PTY_KILL", { terminalId })).toMatchObject({ ok: false });
      expect(await bridge.terminal(key, { terminalId })).toMatchObject({ output: expect.stringContaining("Waiting in test terminal") });
      expect(await bridge.operate(target, "PTY_KILL", { terminalId })).toMatchObject({ ok: true });

      const attachment = {
        hostId, workspaceId, chatId, accountId: "Owner", owner: "personal" as const, ownerId: "Owner",
        projectId: "project", repositoryId: "web", accessRevision: "v1",
      };
      const current = () => attachment;
      const reader = await app.openChatReader(caller, current);
      if (!reader) throw new Error("Could not open the portable host reader");
      expect(reader.capabilities).toEqual(["transcript", "pending", "runtime"]);
      const page = await reader.read({ method: "transcript", limit: 200 });
      if (!page.ok || page.value.method !== "transcript") throw new Error("Missing portable history");
      expect(page.value.window.messages.map(row => JSON.parse(row.payload))).toEqual(before.entries);
      const cursor = page.value.window.messages[1]!.msgId;
      expect(await reader.read({ method: "transcript", beforeMsgId: cursor, limit: 2 })).toEqual({
        ok: true, value: { method: "transcript", window: { messages: page.value.window.messages.slice(0, 1) } },
      });
      expect(await reader.read({ method: "transcript", beforeMsgId: cursor.replace(chatId, chat.chatId), limit: 2 }))
        .toEqual({ ok: false, code: "invalid-frame" });
      const viewer = await paired(host, cleanup, "Viewer", "read");
      const viewing = () => ({ ...attachment, accountId: "Viewer" });
      const readOnly = await viewer.app.openChatReader(caller, viewing);
      if (!readOnly) throw new Error("Missing read-only history");
      expect(await viewer.bridge.searchMessages(key, id)).toEqual(found);
      expect(await readOnInstalledHost(viewer.bridge, key, chatKey)).toEqual(metadata);
      expect(readOnly.capabilities).toEqual(["transcript"]);
      expect(await readOnly.read({ method: "transcript", limit: 200 })).toEqual(page);
      expect(await readOnly.read({ method: "pending" })).toEqual({ ok: false, code: "unsupported" });
      expect(await readOnly.read({ method: "runtime" })).toEqual({ ok: false, code: "unsupported" });
      expect(await viewer.app.openPromptQueue(caller, viewing)).toBeNull();
      readOnly.close();
      expect(await reader.read({ method: "pending" })).toEqual({ ok: true, value: { method: "pending", permissions: [] } });
      const inventory = await reader.read({ method: "runtime" });
      if (!inventory.ok || inventory.value.method !== "runtime") throw new Error("Expected the host runtime inventory");
      expect(inventory.value.providers.find(row => row.agent.provider === "opencode")).toMatchObject({
        agent: { provider: "opencode", allowed: true, unavailable: [] }, setup: [], logins: [],
      });
      const limitedReader = await limited.app.openChatReader(caller, () => ({ ...attachment, accountId: "Limited" }));
      if (!limitedReader) throw new Error("Could not open the limited host reader");
      expect(limitedReader.capabilities).toEqual(["transcript", "pending"]);
      expect(await limitedReader.read({ method: "runtime" })).toEqual({ ok: false, code: "unsupported" });
      limitedReader.close();
      expect(await app.openPromptQueue({ ...caller, document: 2 }, current)).toBeNull();
      expect(await app.openPromptQueue(caller, () => ({ ...attachment, accountId: "Other" }))).toBeNull();
      expect(await app.openPromptQueue(caller, () => ({ ...attachment, repositoryId: "other" }))).toBeNull();
      expect(await app.openPromptQueue(caller, () => ({ ...attachment, chatId: randomUUID() }))).toBeNull();
      const queue = await app.openPromptQueue(caller, current);
      if (!queue) throw new Error("Could not open the attached queue");
      host.cli("host", "stop");
      expect(await host.host.exit).toBe(0);
      await expect.poll(() => bridge.host(hostId)?.connected).toBe(false);
      const draft = { operationId: randomUUID(), text: randomUUID() };
      expect(await queue.putUnsent(draft)).toEqual({ ok: true });
      expect(await queue.deliver()).toMatchObject({ ok: false });
      expect(await queue.list()).toEqual([{ ...draft, state: "unsent" }]);
      // Left here, it would go out on connect.
      expect(await queue.cancelUnsent(draft.operationId)).toBe(true);
      const restarted = await host.start();
      expect(await bridge.connect(hostId)).toMatchObject({ ok: true });
      expect(await bridge.searchMessages(key, id)).toEqual(found);
      expect(await history()).toEqual(before);
      expect(await scoped.bridge.connect(hostId)).toMatchObject({ ok: true });
      expect(await scoped.bridge.workspaces(hostId)).toMatchObject([{ key: other.key }]);
      expect(await scoped.bridge.messages(otherKey)).toEqual(transcript);
      expect(await scoped.bridge.searchMessages(other.key, id)).toMatchObject({ hits: [] });
      const restored = scoped.bridge.content(hostId)?.transcripts;
      expect(Object.keys(restored ?? {})).toEqual([chat.chatId]);
      expect(restored?.[chat.chatId]?.entries).toEqual(transcript.entries);
      expect(await reader.read({ method: "runtime" })).toMatchObject({ ok: false });
      expect(bridge.content(hostId)?.transcripts[chatId]?.entries).toEqual(before.entries);
      // Host shutdown may append session/close. Reconnecting must not deliver another prompt.
      expect(await prompts()).toEqual(sent);
      expect(await limited.bridge.connect(hostId)).toMatchObject({ ok: true });
      const second = await limited.app.openPromptQueue(caller, () => ({ ...attachment, accountId: "Limited" }));
      if (!second) throw new Error("Could not open the second device's queue");
      expect(await second.list()).toEqual([]);
      expect(await second.deliver()).toMatchObject({ ok: false, reason: "unknown-operation" });
      expect(await prompts()).toEqual(sent);
      const reopened = await app.openPromptQueue(caller, current);
      if (!reopened) throw new Error("Could not reconnect to the attached queue");
      attachment.accessRevision = "v2";
      expect(await queue.list()).toBeNull();
      expect(await reopened.deliver()).toMatchObject({ ok: false });
      attachment.accessRevision = "v1";
      expect(await reopened.putUnsent(draft)).toEqual({ ok: true });
      expect(await reopened.list()).toEqual([{ ...draft, state: "unsent" }]);
      expect(await reopened.deliver()).toMatchObject({ ok: true });
      await expect.poll(async () => (await prompts()).length, { timeout: 20_000 }).toBe(2);
      expect((await prompts())[1].wirePrompt).toContainEqual({ type: "text", text: draft.text });
      expect(await reopened.list()).toEqual([]);
      expect(await reopened.deliver()).toMatchObject({ ok: false, reason: "unknown-operation" });
      expect(await prompts()).toHaveLength(2);
      await expect.poll(async () => (await history()).entries.at(-1)?.kind, { timeout: 20_000 }).toBe("done");
      expect(await limited.bridge.operate(target, "AGENT_PROMPT", { chatId, prompt: "denied again" }))
        .toMatchObject({ ok: false, reason: "capability-not-granted" });
      const next = randomUUID();
      expect(await bridge.operate(target, "AGENT_PROMPT", { chatId, prompt: next }))
        .toMatchObject({ ok: true, result: { state: "started" } });
      await expect.poll(async () => (await prompts()).length, { timeout: 20_000 }).toBe(3);
      expect((await prompts())[2].wirePrompt).toContainEqual({ type: "text", text: next });
      await expect.poll(async () => (await history()).entries.at(-1)?.kind, { timeout: 20_000 }).toBe("done");
      expect(await peer.bridge.connect(hostId)).toMatchObject({ ok: true });
      for (const device of [bridge, peer.bridge]) cleanup.push(device.queues.subscribe(chatKey, () => {}));
      const chosen = (device: RemoteHostBridge) => device.queues.view(chatKey)?.choice;
      await expect.poll(() => [chosen(bridge), chosen(peer.bridge)]).toEqual([{ modeId: null, modelId: null }, { modeId: null, modelId: null }]);
      await bridge.agentLists.refresh(hostId);
      expect(bridge.agentLists.view(hostId)?.agents.find(agent => agent.provider === "opencode")?.models)
        .toEqual(expect.arrayContaining([expect.objectContaining({ id: "large", name: "Large" })]));
      await expect(bridge.queues.choose(chatKey, { modelId: "missing" })).rejects.toMatchObject({ reason: "agent-choice-invalid" });
      expect(chosen(bridge)).toEqual({ modeId: null, modelId: null });
      await bridge.queues.choose(chatKey, { modelId: "large" });
      await expect.poll(() => chosen(peer.bridge)).toEqual({ modeId: null, modelId: "large" });
      await peer.bridge.queues.choose(chatKey, { modelId: null });
      await expect.poll(() => chosen(bridge)).toEqual({ modeId: null, modelId: null });
      expect(await bridge.offlineChats()).toEqual({ on: false, count: 0, bytes: 0 });
      expect(await bridge.keepChats(true)).toBe(true);
      const window = await panel("messages.window", { chatId: chatKey, limit: 50 }) as { messages: { msgId: string; kind: string }[] };
      await expect.poll(async () => (await bridge.offlineChats())?.count, { timeout: 10_000 }).toBe(1);
      host.cli("host", "stop");
      expect(await restarted.exit).toBe(0);
      await expect.poll(() => bridge.host(hostId)?.connected).toBe(false);
      const readable = window.messages.filter(message => message.kind === "text").map(message => message.msgId);
      expect((await bridge.savedMessages(chatKey))?.map(message => message.id)).toEqual(readable);
      const offline = { operationId: randomUUID(), text: randomUUID(), modeId: null, modelId: "large" }, queued = { hostId, workspaceId, chatId };
      expect(await app.devicePrompts(caller, queued, { do: "save", ...offline })).toMatchObject({ ok: true, result: { prompts: [{ ...offline, state: "unsent" }] } });
      app.contentsEnded(caller.contents);
      const again = await host.start();
      // The app opens again and nobody presses Connect: the message goes out.
      const opened = await start();
      await expect.poll(async () => (await prompts(opened.bridge)).length, { timeout: 20_000 }).toBe(4);
      expect((await prompts(opened.bridge))[3].wirePrompt).toContainEqual({ type: "text", text: offline.text });
      // The message keeps the model it was written with, though the chat's own is another.
      expect((await audit(opened.bridge)).filter(entry => entry.method === "session/prompt" || entry.method === "configured" && entry.value === "large")
        .map(entry => entry.method)).toEqual([...Array(3).fill("session/prompt"), "configured", "session/prompt"]);
      expect(await opened.app.read(caller, hostId, "chats.queue", target, { chatId, includeChoice: true })).toMatchObject({ result: { choice: { modelId: null } } });
      await expect.poll(async () => (await opened.app.devicePrompts(caller, queued, { do: "list" })).result).toMatchObject({ prompts: [], failed: [] });
      expect(opened.app.hosts(caller).hosts).toMatchObject([{ connected: true, reconnects: true }]);
      expect(await opened.bridge.disconnect(hostId)).toEqual({ ok: true });
      expect(opened.app.hosts(caller).hosts).toMatchObject([{ hostId, connected: false }]);
      opened.app.contentsEnded(caller.contents);
      const stopped = await start();
      await stopped.bridge.refresh();
      cleanup.push(stopped.bridge.rows.subscribe(() => {}));
      await expect.poll(() => stopped.bridge.rows.view(), { timeout: 10_000 }).toMatchObject([
        { key, repository: { repositoryId: "web" }, organizationId: null, saved: [{ key: chatKey, title: "Synthetic turn", agentId: "opencode" }] },
      ]);
      expect((await stopped.bridge.savedMessages(chatKey))?.map(message => message.id)).toEqual(readable);
      expect(await stopped.bridge.keepChats(false)).toBe(true);
      expect(await stopped.bridge.savedMessages(chatKey)).toBeNull();
      await expect.poll(() => stopped.bridge.rows.view()).toEqual([]);
      expect(await stopped.bridge.offlineChats()).toEqual({ on: false, count: 0, bytes: 0 });
      await expect(stopped.bridge.workspaces(hostId)).rejects.toThrow();
      expect(stopped.app.hosts(caller).hosts).toMatchObject([{ hostId, connected: false, state: null }]);
      expect(stopped.app.hosts(caller).hosts[0]).not.toHaveProperty("reconnects");
      expect(await reopened.list()).toBeNull();
      expect(await reopened.putUnsent({ ...draft, operationId: randomUUID() })).toMatchObject({ ok: false });
      host.cli("host", "stop");
      expect(await again.exit).toBe(0);
    } finally {
      for (const close of cleanup) close();
      // The host installs its permission plugin in a read-only directory, even for a synthetic ACP process.
      const plugins = join(host.profile, "data", "agent-runtimes", "opencode", "permission-defaults");
      if (existsSync(plugins)) {
        for (const entry of readdirSync(plugins, { withFileTypes: true })) {
          if (entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name)) chmodSync(join(plugins, entry.name), 0o700);
        }
      }
      host.cleanup();
    }
  }, 90_000);

it.runIf(process.platform === "linux" && process.env.ZEROS_TEST_INSTALLED_LOCAL === "1")(
  "opens, types in, shows again and closes a terminal on the installed host", async () => {
    const host = await installedDirectHost({ terminals: true });
    const cleanup: (() => void)[] = [];
    try {
      const bubblewrap = process.env.ZEROS_TEST_BWRAP;
      if (bubblewrap) {
        const executable = join(host.folder, "bwrap");
        copyFileSync(bubblewrap, executable);
        chmodSync(executable, 0o755);
        host.cli("host", "stop");
        expect(await host.host.exit).toBe(0);
        host.cli("host", "bubblewrap", "set", "--executable", executable, "--sha256", createHash("sha256").update(readFileSync(executable)).digest("hex"));
        await host.start();
      }
      const { bridge, hostId } = await paired(host, cleanup, "Owner", "read edit create-workspace run-agent terminal");
      const created = await bridge.operate({ kind: "repository", hostId, repositoryId: "web" }, "workspace.create", {});
      const target = { hostId, workspaceId: (created.result as { workspaceId: string }).workspaceId };
      const key = remoteWorkspaceKey(target), tab = remoteScopedId(target, "pty-1");
      let output = "", ended = 0;
      cleanup.push(onRemoteRouterChange(frame => {
        if (frame?.type === "PTY_DATA") output += String(frame.data);
        if (frame?.type === "PTY_EXIT") ended += 1;
      }));
      const hide = bridge.terminals.watch(tab);
      await bridge.terminals.create(tab, key, { cols: 80, rows: 24 });
      bridge.terminals.write(tab, "echo first-$((40 + 2))\r");
      await expect.poll(() => output, { timeout: 10_000 }).toContain("first-42");
      hide();
      bridge.terminals.write(tab, "echo second-$((40 + 3))\r");
      expect(await bridge.terminals.create(tab, key, { cols: 100, rows: 30 })).toMatchObject({ reattached: true, replay: expect.stringContaining("first-42") });
      bridge.terminals.watch(tab);
      bridge.terminals.write(tab, "until [ \"$(stty size)\" = '30 100' ]; do :; done; echo wide-$((40 + 4))\r");
      await expect.poll(() => output, { timeout: 10_000 }).toContain("wide-44");
      bridge.terminals.write(tab, "exit\r");
      await expect.poll(() => ended, { timeout: 10_000 }).toBe(1);
      await bridge.terminals.create(tab, key, { cols: 80, rows: 24 });
      expect(await bridge.terminal(key, {})).toMatchObject({ terminals: [{ terminalId: expect.any(String) }] });
      bridge.terminals.kill(tab);
      await expect.poll(() => bridge.terminal(key, {}), { timeout: 10_000 }).toEqual({ terminals: [] });
    } finally {
      for (const close of cleanup) close();
      host.cleanup();
    }
  }, 90_000);
