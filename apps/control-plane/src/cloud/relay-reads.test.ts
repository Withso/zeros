import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { CLOUD_V2_CLIENT_OPERATIONS } from "./contract.js";
import { cloudClientReadFrame } from "./execution/clients.js";
import type { CloudExecutionContexts } from "./execution/store.js";
import { CLOUD_V2_BRIDGE_PROTOCOL, CloudV2Relay, type CloudV2RelayDeps } from "./relay.js";
import type { CloudV2Workspace } from "./store.js";
import { newCloudV2Token } from "./tokens.js";

describe("relay read classification", () => {
  it.each(CLOUD_V2_CLIENT_OPERATIONS)("keeps credentialed %s behind execution admission", op => {
    expect(cloudClientReadFrame({ type: "WORKSPACE_REQUEST", id: "request", op, params: { fetch: true, includeFirstPush: true } })).toBe(false);
  });

  it("admits the chat changes after a number as a read", () => {
    expect(cloudClientReadFrame({ type: "WORKSPACE_REQUEST", id: "request", op: "chats.changes", params: { epoch: "run", after: 3 } })).toBe(true);
    expect(cloudClientReadFrame({ type: "WORKSPACE_REQUEST", id: "request", op: "messages.changes", params: { chatId: "c", epoch: "run", after: 3 } })).toBe(true);
  });

  it("admits the later parts of a bounded transcript read as reads, like its first", () => {
    const at = { chatId: "c", epoch: "run", after: 3, maxBytes: 1_048_576 };
    expect(cloudClientReadFrame({ type: "WORKSPACE_REQUEST", id: "request", op: "messages.window", params: { chatId: "c", maxBytes: 1_048_576 } })).toBe(true);
    expect(cloudClientReadFrame({ type: "WORKSPACE_REQUEST", id: "request", op: "messages.windowPart", params: { ...at, start: 0, end: 9 } })).toBe(true);
    expect(cloudClientReadFrame({ type: "WORKSPACE_REQUEST", id: "request", op: "messages.rowPart", params: { ...at, msgId: "m", offset: 0 } })).toBe(true);
  });

  it("admits a file's blame as a read", () => {
    expect(cloudClientReadFrame({ type: "WORKSPACE_REQUEST", id: "request", op: "git.blame", params: { filePath: "src/a.ts" } })).toBe(true);
  });

  it("requires lifecycle admission to prepare an archive", () => {
    const frame = { type: "WORKSPACE_REQUEST", id: "request", op: "workspace.get" };
    expect(cloudClientReadFrame(frame)).toBe(true);
    expect(cloudClientReadFrame({ ...frame, params: { archiveCheck: true } })).toBe(false);
  });

  it("distinguishes the branch catalog's cached read from its fetch", () => {
    const frame = { type: "WORKSPACE_REQUEST", id: "request", op: "git.repoBranchCatalog" };
    expect(cloudClientReadFrame(frame)).toBe(true);
    expect(cloudClientReadFrame({ ...frame, params: { fetch: false } })).toBe(true);
    expect(cloudClientReadFrame({ ...frame, params: { fetch: true } })).toBe(false);
  });

  it("requires acting-user admission for a remote first-push probe", () => {
    const frame = { type: "WORKSPACE_REQUEST", id: "request", op: "git.status" };
    expect(cloudClientReadFrame(frame)).toBe(true);
    expect(cloudClientReadFrame({ ...frame, params: { includeFirstPush: true } })).toBe(false);
  });

  it.each([
    null, {}, { type: "WORKSPACE_REQUEST", op: "file.read" },
    { type: "WORKSPACE_REQUEST", id: "", op: "file.read" },
    { type: "WORKSPACE_REQUEST", id: 1, op: "file.read" },
    { type: "WORKSPACE_REQUEST", id: "x".repeat(257), op: "file.read" },
    { type: "WORKSPACE_REQUEST", id: "request", op: "unknown.read" },
    { type: "PTY_WRITE", id: "request", op: "file.read" },
    { type: "AGENT_PROMPT", id: "request", op: "file.read" },
    { type: "AGENT_STEER", id: "request", op: "file.read" },
  ])("does not give malformed, unknown or non-workspace frames a read proof: %j", frame => {
    expect(cloudClientReadFrame(frame)).toBe(false);
  });
});

describe("activated relay read admission", () => {
  let relay: CloudV2Relay, server: Server, worker: WebSocketServer, app: WebSocket;
  let now: number, contextEnd: number, tokenEnd: number, allowed: boolean;
  let notify: () => void, frames: any[], replies: any[];
  let clients: { current: ReturnType<typeof vi.fn>; forward: ReturnType<typeof vi.fn> };
  const markPersonActivity = vi.fn(async () => {});
  let ticket: string;
  const validateGrant = vi.fn(async () => ({ until: now + 30_000 }));
  const workspaceId = randomUUID(), contextId = randomUUID(), bootId = randomUUID();
  const workspace = { id: workspaceId, organizationId: workspaceId, creatorUserId: workspaceId, name: "fixture", repository: "o/r",
    branch: "main", baseBranch: "main", state: "running", boatSandboxId: "bx_fixture", computerBuildId: null, errorCode: null,
    activeAt: null, archivedAt: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() } as CloudV2Workspace;

  beforeEach(async () => {
    now = Date.now(); contextEnd = now + 30_000; tokenEnd = now + 60_000; allowed = true; frames = []; replies = []; notify = () => {};
    markPersonActivity.mockClear();
    validateGrant.mockClear();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const assertCurrent = () => {
      if (!allowed) throw new HttpError(403, "member_access_revoked", "Access was revoked");
      if (now >= contextEnd || now >= tokenEnd) throw new HttpError(409, "actor_changed", "The context expired");
      return { context: { id: contextId, kind: "client", expires_at: new Date(contextEnd), client_token_expires_at: new Date(tokenEnd) },
        proof: { until: Math.min(contextEnd, now + 30_000) } };
    };
    clients = { current: vi.fn(async () => assertCurrent()), forward: vi.fn(async () => { assertCurrent(); }) };
    worker = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: () => "zeros.cloud.v2.worker" });
    worker.on("headers", headers => headers.push("X-Zeros-Worker-Features: acting-user-v1"));
    worker.on("connection", socket => socket.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await new Promise<void>(resolve => worker.once("listening", resolve));
    ticket = newCloudV2Token("connect").token;
    const deps: CloudV2RelayDeps = {
      now: () => now,
      store: {
        consumeConnectTicket: async value => value === ticket ? { userId: workspaceId, accessEpoch: "0", wake: false, sessionId: "session",
          execution: { signatureVersion: 2, signature: "fixture", stopGeneration: "0", tokenEnd } } : null,
        get: async () => workspace, accessEpoch: async () => "0", loginRevision: async () => "0",
        appAccessSnapshot: async () => ({ accessEpoch: "0", activeSessionIds: ["session"] }),
        markMachinePersonActivity: markPersonActivity,
      },
      execution: { clients: { ...clients, open: async () => ({ contextId, userId: workspaceId, expiresAt: contextEnd }),
        validateGrant, close: async () => {} }, workspace: async () => ({ workspace }) } as unknown as CloudExecutionContexts,
      securityEvents: { start: async () => {}, subscribe: listener => { notify = listener; return () => { notify = () => {}; }; } },
      config: async () => ({ t: "config", loginRevision: "0", actingUser: 1, agents: {},
        workspace: { id: workspaceId, organizationId: workspaceId, repository: "o/r", branch: "main", baseBranch: "main", checkoutPath: "/home/user/o/r" } }),
      workerRoute: async () => ({ workspace, accessEpoch: "0", executionMode: "active", bootId,
        url: `http://127.0.0.1:${(worker.address() as AddressInfo).port}`, token: "synthetic-port-token" }),
      mintWorkerToken: () => "synthetic-grant", wake: async () => {}, answerOffline: async () => null,
    };
    relay = new CloudV2Relay(deps);
    server = createServer();
    server.on("upgrade", (request, socket, head) => { if (!relay.handleUpgrade(request, socket, head)) socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    app = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v2/cloud/workspaces/${workspaceId}/bridge`,
      [CLOUD_V2_BRIDGE_PROTOCOL, `ticket.${ticket}`]);
    app.on("message", raw => replies.push(JSON.parse(String(raw))));
    await new Promise<void>((resolve, reject) => { app.once("open", resolve); app.once("error", reject); });
    await expect.poll(() => frames.some(frame => frame.t === "open")).toBe(true);
  });

  afterEach(async () => {
    app?.terminate(); relay?.close();
    for (const socket of worker?.clients ?? []) socket.terminate();
    if (worker) await new Promise<void>(resolve => worker.close(() => resolve()));
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    vi.restoreAllMocks();
  });

  const send = (id: string, op = "messages.windowOlder", params: unknown = {}) => app.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id, op, params }));
  const forwarded = (id: string) => frames.some(frame => frame.t === "frame" && frame.frame.id === id);
  const read = async (id: string, op?: string, params?: unknown) => { send(id, op, params); await expect.poll(() => forwarded(id)).toBe(true); };
  const nextReceipt = () => {
    const room = (relay as unknown as { rooms: Map<string, { clients: Map<string, { ws: WebSocket }> }> }).rooms.get(workspaceId)!;
    const socket = [...room.clients.values()][0]!.ws;
    return new Promise<void>(resolve => socket.once("message", () => resolve()));
  };

  it("checks each greeting against the acting client even with fresh room authority", async () => {
    const greeting = { type: "CONNECTED", source: "browser", timestamp: now, id: "hello", protocolVersion: 22, capabilities: ["element-select"] };
    app.send(JSON.stringify(greeting));
    await read("after-greeting");
    expect(clients.forward).toHaveBeenCalledExactlyOnceWith(workspaceId, contextId, greeting);
    expect.soft(forwarded(greeting.id)).toBe(false);
    const checks = clients.current.mock.calls.length;
    allowed = false;
    app.send(JSON.stringify({ ...greeting, id: "revoked" }));
    await expect.poll(() => replies.at(-1)).toMatchObject({ requestId: "revoked", code: "member_access_revoked" });
    expect(clients.current).toHaveBeenCalledTimes(checks);
    expect(clients.forward).toHaveBeenCalledTimes(2);
    expect(forwarded("revoked")).toBe(false);
    expect(markPersonActivity).not.toHaveBeenCalled();
  });

  it("opens each admitted device once on a worker that reconnects during its grant check", async () => {
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    validateGrant.mockImplementationOnce(async () => ({ until: now + 30_000 })).mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return { until: now + 30_000 };
    });
    const second = new WebSocket(app.url, [CLOUD_V2_BRIDGE_PROTOCOL, `ticket.${ticket}`]);
    try {
      await entered.promise;
      frames.length = 0;
      for (const socket of worker.clients) socket.terminate();
      await expect.poll(() => frames.filter(frame => frame.t === "open").length).toBe(2);
      resume.resolve();
      second.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "second-ready", op: "git.status", params: {} }));
      await expect.poll(() => forwarded("second-ready")).toBe(true);
      expect(markPersonActivity).not.toHaveBeenCalled();
      second.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "person-edits", op: "file.write", params: {} }));
      await expect.poll(() => forwarded("person-edits")).toBe(true);
      const open = new Set<string>();
      for (const message of frames) {
        if (message.t === "open") open.add(message.clientId);
        if (message.t === "frame") expect(open.has(message.clientId)).toBe(true);
      }
      expect(markPersonActivity).toHaveBeenCalledExactlyOnceWith(workspaceId, "0", 0);
      expect(frames.filter(frame => frame.t === "open")).toHaveLength(2);
    } finally { resume.resolve(); second.terminate(); }
  });

  it("re-reads each attached device's authority at the same time, not one after another", async () => {
    const second = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v2/cloud/workspaces/${workspaceId}/bridge`,
      [CLOUD_V2_BRIDGE_PROTOCOL, `ticket.${ticket}`]);
    try {
      await new Promise<void>((resolve, reject) => { second.once("open", resolve); second.once("error", reject); });
      await expect.poll(() => frames.filter(frame => frame.t === "open").length).toBe(2);
      await read("warm");
      const pending: Array<() => void> = [];
      const original = clients.current.getMockImplementation()!;
      clients.current.mockClear();
      clients.current.mockImplementation(() => new Promise(resolve => pending.push(() => resolve(original()))));
      notify();
      // Sequential checks would leave the second device's read unstarted until the first returned.
      await expect.poll(() => pending.length).toBe(2);
      for (const release of pending) release();
      clients.current.mockImplementation(original);
    } finally { second.terminate(); }
  });

  it("does not let a read that started before a device attached cover that device", async () => {
    await read("warm");
    const pending: Array<() => void> = [];
    const original = clients.current.getMockImplementation()!;
    clients.current.mockImplementation(() => new Promise(resolve => pending.push(() => resolve(original()))));
    notify();
    await expect.poll(() => pending.length).toBe(1);
    const second = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v2/cloud/workspaces/${workspaceId}/bridge`,
      [CLOUD_V2_BRIDGE_PROTOCOL, `ticket.${ticket}`]);
    try {
      await new Promise<void>((resolve, reject) => { second.once("open", resolve); second.once("error", reject); });
      const room = () => (relay as unknown as { rooms: Map<string, { clients: Map<string, unknown>; authorizedUntil?: number }> }).rooms.get(workspaceId)!;
      // The second device's own admission check finishes first and attaches it while the older read is still out.
      await expect.poll(() => pending.length).toBe(2);
      clients.current.mockImplementation(original);
      pending[1]!();
      await expect.poll(() => room().clients.size).toBe(2);
      pending[0]!();
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      expect(room().authorizedUntil).toBeUndefined();
    } finally { second.terminate(); }
  });

  it("serves an admitted burst of history, file and Git reads without per-frame execution admission", async () => {
    for (const [id, op] of [["history", "messages.windowOlder"], ["file", "file.read"], ["git", "git.status"], ["blame", "git.blame"]]) await read(id!, op);
    expect(clients.forward).not.toHaveBeenCalled();
  });

  it("keeps admitted reads beyond five seconds without another authority read", async () => {
    await read("warm"); clients.current.mockClear();
    for (const milliseconds of [6_000, 5_000, 5_000, 5_000, 5_000]) {
      now += milliseconds;
      await read(`read-${now}`);
    }
    expect(clients.current).not.toHaveBeenCalled();
    expect(clients.forward).not.toHaveBeenCalled();
  });

  it("keeps worker output beyond five seconds inside the same authority proof", async () => {
    await read("warm"); clients.current.mockClear();
    const clientId = frames.find(frame => frame.t === "open").clientId;
    now += 6_000;
    [...worker.clients][0]!.send(JSON.stringify({ t: "frame", clientId, frame: { requestId: "output-after-five" } }));
    await expect.poll(() => replies.some(reply => reply.requestId === "output-after-five")).toBe(true);
    expect(clients.current).not.toHaveBeenCalled();
  });

  it("bounds a lost removal notice at the proof's thirty-second expiry", async () => {
    await read("warm");
    allowed = false; now += 29_999;
    await read("within-window");
    now += 1;
    send("at-deadline");
    await expect.poll(() => app.readyState).toBe(WebSocket.CLOSED);
    expect(forwarded("at-deadline")).toBe(false);
  });

  it("ends reads at the sign-in expiry when a removal notice is lost and the context lasts longer", async () => {
    contextEnd = now + 120_000;
    now += 40_000;
    await read("renewed-context");
    allowed = false; now += 19_999;
    await read("before-token-expiry");
    now += 1;
    send("at-token-expiry");
    await expect.poll(() => app.readyState).toBe(WebSocket.CLOSED);
    expect(forwarded("at-token-expiry")).toBe(false);
  });

  it("parks reads behind a received security hint while its fresh authority read is pending", async () => {
    await read("warm");
    let resume!: () => void;
    clients.current.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { resume = resolve; });
      throw new HttpError(403, "member_access_revoked", "Access was revoked");
    });
    notify();
    await expect.poll(() => typeof resume).toBe("function");
    const received = nextReceipt();
    send("after-hint");
    await received;
    expect(forwarded("after-hint")).toBe(false);
    resume();
    await expect.poll(() => app.readyState).toBe(WebSocket.CLOSED);
    expect(forwarded("after-hint")).toBe(false);
  });

  it("delivers output held behind an authority read when another device attaches during it", async () => {
    await read("warm");
    const pending: Array<() => void> = [];
    const original = clients.current.getMockImplementation()!;
    clients.current.mockImplementation(() => new Promise(resolve => pending.push(() => resolve(original()))));
    notify();
    await expect.poll(() => pending.length).toBe(1);
    const clientId = frames.find(frame => frame.t === "open").clientId;
    const carrier = [...worker.clients][0]!;
    carrier.send(JSON.stringify({ t: "frame", clientId, frame: { requestId: "output-during-attach" } }));
    const second = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v2/cloud/workspaces/${workspaceId}/bridge`,
      [CLOUD_V2_BRIDGE_PROTOCOL, `ticket.${ticket}`]);
    try {
      await new Promise<void>((resolve, reject) => { second.once("open", resolve); second.once("error", reject); });
      const room = () => (relay as unknown as { rooms: Map<string, { clients: Map<string, unknown> }> }).rooms.get(workspaceId)!;
      await expect.poll(() => pending.length).toBe(2);
      clients.current.mockImplementation(original);
      pending[1]!();
      await expect.poll(() => room().clients.size).toBe(2);
      pending[0]!();
      // A changed roster is not a failed verification: re-check it rather than drop the shared carrier.
      await expect.poll(() => replies.some(reply => reply.requestId === "output-during-attach")).toBe(true);
      expect(carrier.readyState).toBe(WebSocket.OPEN);
    } finally { second.terminate(); }
  });

  it("parks worker output immediately behind a received removal notice", async () => {
    await read("warm");
    let resume!: () => void;
    clients.current.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { resume = resolve; });
      throw new HttpError(403, "member_access_revoked", "Access was revoked");
    });
    const authorized = vi.spyOn(relay as any, "authorized");
    notify();
    await expect.poll(() => typeof resume).toBe("function");
    try {
      const clientId = frames.find(frame => frame.t === "open").clientId;
      [...worker.clients][0]!.send(JSON.stringify({ t: "frame", clientId, frame: { requestId: "output-after-notice" } }));
      await expect.poll(() => authorized.mock.calls.length).toBe(2);
      expect(replies.some(reply => reply.requestId === "output-after-notice")).toBe(false);
    } finally { resume(); }
    await expect.poll(() => app.readyState).toBe(WebSocket.CLOSED);
    expect(replies.some(reply => reply.requestId === "output-after-notice")).toBe(false);
  });

  it("closes instead of losing buffered output when its authority expires during the read", async () => {
    await read("warm");
    contextEnd = now + 120_000; now += 30_000;
    let resume!: () => void;
    const current = clients.current.getMockImplementation()!;
    clients.current.mockImplementationOnce(async (...args) => {
      const proof = await current(...args);
      await new Promise<void>(resolve => { resume = resolve; });
      return proof;
    });
    const clientId = frames.find(frame => frame.t === "open").clientId;
    [...worker.clients][0]!.send(JSON.stringify({ t: "frame", clientId, frame: { requestId: "expired-output" } }));
    await expect.poll(() => typeof resume).toBe("function");
    now += 30_000; resume();
    await expect.poll(() => app.readyState).toBe(WebSocket.CLOSED);
    expect(replies.some(reply => reply.requestId === "expired-output")).toBe(false);
  });

  it.each(["file.write", "git.fetch", "git.repoBranchCatalog", "chats.upsert", "chats.delete", "messages.import", "unknown.read"])(
    "keeps %s on current execution admission", async op => {
      await read("warm"); clients.forward.mockClear();
      await read("guarded", op, { fetch: true });
      expect(clients.forward).toHaveBeenCalledOnce();
    });

  it("does not forward a queued read after its proof expires while an earlier mutation is held", async () => {
    await read("warm");
    let resume!: () => void;
    clients.forward.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
    send("held-write", "file.write");
    await expect.poll(() => typeof resume).toBe("function");
    const received = nextReceipt();
    send("queued-read");
    await received;
    allowed = false; now += 30_000; resume();
    await expect.poll(() => app.readyState).toBe(WebSocket.CLOSED);
    expect(forwarded("queued-read")).toBe(false);
  });

  it("clips a renewed read window to the context's earlier expiry", async () => {
    contextEnd = now + 1_000;
    notify();
    await read("short-context");
    now += 1_000; send("expired-context");
    await expect.poll(() => app.readyState === WebSocket.CLOSED || replies.some(reply => reply.requestId === "expired-context")).toBe(true);
    expect(forwarded("expired-context")).toBe(false);
  });

  it("refuses a read whose authority refresh outlives its window without taking mutation admission", async () => {
    await read("warm");
    contextEnd = now + 120_000;
    const current = clients.current.getMockImplementation()!;
    clients.current.mockImplementation(async (...args) => {
      const proof = await current(...args);
      now += 30_001;
      return proof;
    });
    notify();
    send("slow-refresh");
    await expect.poll(() => app.readyState === WebSocket.CLOSED || forwarded("slow-refresh")).toBe(true);
    expect(forwarded("slow-refresh")).toBe(false);
    expect(clients.forward).not.toHaveBeenCalled();
  });

  it("coalesces a terminal typing burst held behind one write instead of closing the bridge", async () => {
    await read("warm");
    let resume!: () => void;
    clients.forward.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
    const typed = Array.from({ length: 100 }, (_, index) => String.fromCharCode(97 + index % 26)).join("");
    const write = (index: number) => app.send(JSON.stringify({ type: "PTY_WRITE", id: `w${index}`, sessionId: "terminal", data: typed[index] }));
    write(0);
    await expect.poll(() => typeof resume).toBe("function");
    const room = (relay as unknown as { rooms: Map<string, { clients: Map<string, { ws: WebSocket }> }> }).rooms.get(workspaceId)!;
    let received = 0;
    [...room.clients.values()][0]!.ws.on("message", () => { received++; });
    for (let index = 1; index < typed.length; index++) write(index);
    await expect.poll(() => received === typed.length - 1 || app.readyState !== WebSocket.OPEN).toBe(true);
    expect(app.readyState).toBe(WebSocket.OPEN);
    resume();
    const written = () => frames.filter(frame => frame.t === "frame" && frame.frame.type === "PTY_WRITE").map(frame => frame.frame.data).join("");
    await expect.poll(written).toBe(typed);
    expect(clients.forward).toHaveBeenCalledTimes(2);
    expect(app.readyState).toBe(WebSocket.OPEN);
  });

  it("coalesces only terminal writes with the same input source and keeps the PTY byte order", async () => {
    await read("warm");
    let resume!: () => void;
    clients.forward.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
    const write = (id: string, data: string, inputSource?: "user" | "auto") =>
      app.send(JSON.stringify({ type: "PTY_WRITE", id, source: "browser", timestamp: now, sessionId: "terminal", data, inputSource }));
    write("held", "a", "user");
    await expect.poll(() => typeof resume).toBe("function");
    const room = (relay as unknown as { rooms: Map<string, { clients: Map<string, { ws: WebSocket }> }> }).rooms.get(workspaceId)!;
    let received = 0;
    [...room.clients.values()][0]!.ws.on("message", () => { received++; });
    write("cursor", "\x1b[1;1R", "auto");
    write("attributes", "\x1b[?1;2c", "auto");
    write("typed", "bc", "user");
    write("legacy", "d");
    await expect.poll(() => received).toBe(4);
    resume();
    const writes = () => frames.flatMap(item => item.t === "frame" && item.frame.type === "PTY_WRITE"
      ? [[item.frame.inputSource, item.frame.data]] : []);
    await expect.poll(writes).toEqual([
      ["user", "a"], ["auto", "\x1b[1;1R\x1b[?1;2c"], ["user", "bc"], [undefined, "d"],
    ]);
    expect(markPersonActivity).toHaveBeenCalledOnce(); // One mark across the typing batches.
  });

  it("does not refresh person activity for a refused execution client", async () => {
    clients.forward.mockRejectedValueOnce(new Error("execution unavailable"));
    const closed = new Promise<number>(resolve => app.once("close", resolve));
    app.send(JSON.stringify({ type: "PTY_WRITE", id: "refused", source: "browser", timestamp: now,
      sessionId: "terminal", data: "x", inputSource: "user" }));
    expect(await closed).toBe(1013);
    await expect.poll(() => frames.some(frame => frame.t === "close")).toBe(true);
    expect(forwarded("refused")).toBe(false);
    expect(markPersonActivity).not.toHaveBeenCalled();
  });
});
