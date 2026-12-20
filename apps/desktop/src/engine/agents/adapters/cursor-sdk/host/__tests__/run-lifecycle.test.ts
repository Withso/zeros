// Drives the REAL cursor-host.cjs over its NDJSON protocol with a scripted SDK
// (fixtures/stub-run-sdk.cjs): Stop keeps the run's usage, queued steering,
// reconnect and MCP sign-in callbacks, typed error details, resumeTurn and the
// host's environment and diagnostics setup.

import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST = path.join(HERE, "..", "cursor-host.cjs");
const STUB = path.join(HERE, "fixtures", "stub-run-sdk.cjs");

type Message = Record<string, unknown>;

class Host {
  readonly events: Message[] = [];
  private readonly child: ChildProcess;
  private buf = "";
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Set<(event: Message) => void>();
  readonly ready: Promise<void>;

  constructor(env: Record<string, string> = {}) {
    this.child = spawn(process.execPath, [HOST], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ZEROS_CURSOR_SDK_ENTRY: STUB, ...env },
    });
    let signal = () => {};
    this.ready = new Promise<void>((resolve) => (signal = resolve));
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => {
      this.buf += chunk;
      let nl = this.buf.indexOf("\n");
      while (nl !== -1) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const message = JSON.parse(line) as Message;
        if (message.k === "ready") signal();
        else if (message.k === "res") {
          const pending = this.pending.get(message.id as number)!;
          this.pending.delete(message.id as number);
          if (message.ok) pending.resolve(message.result);
          else pending.reject(Object.assign(new Error("host error"), { error: message.error }));
        } else if (message.k === "ev") {
          this.events.push(message);
          for (const listener of this.listeners) listener(message);
        }
        nl = this.buf.indexOf("\n");
      }
    });
  }

  request<T = unknown>(op: string, args: Message = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.child.stdin!.write(JSON.stringify({ k: "req", id, op, args }) + "\n");
    });
  }

  next(predicate: (event: Message) => boolean): Promise<Message> {
    const seen = this.events.find(predicate);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve) => {
      const listener = (event: Message) => {
        if (!predicate(event)) return;
        this.listeners.delete(listener);
        resolve(event);
      };
      this.listeners.add(listener);
    });
  }

  dispose(): void {
    this.child.stdin!.end();
    this.child.kill();
  }
}

const hosts: Host[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
});

async function start(env: Record<string, string> = {}) {
  const host = new Host(env);
  hosts.push(host);
  await host.ready;
  const agent = await host.request<{ agentId: string; handleId: string }>("agent.create", {});
  return { host, agent };
}

describe("cursor-host run lifecycle", () => {
  it("returns the stopped run's usage to the wait that follows Stop", async () => {
    const { host, agent } = await start();
    await host.request("agent.send", { ...agent, runId: "r1", message: { text: "cancel" }, options: {} });
    await host.request("run.cancel", { runId: "r1" });
    await expect(host.request("run.wait", { runId: "r1" })).resolves.toMatchObject({
      status: "cancelled",
      usage: { inputTokens: 1200, outputTokens: 34, cacheReadTokens: 800 },
    });
    // The wait released the run; a later wait is the benign empty result.
    await expect(host.request("run.wait", { runId: "r1" })).resolves.toBeNull();
  });

  it("does not let a native wait that never settles hold Stop open", async () => {
    const { host, agent } = await start();
    await host.request("agent.send", { ...agent, runId: "r2", message: { text: "hung-wait" }, options: {} });
    await host.request("run.cancel", { runId: "r2" });
    const started = Date.now();
    await expect(host.request("run.wait", { runId: "r2" })).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(8_000);
  }, 12_000);

  it("reports a steer Cursor queued as its own follow-up", async () => {
    const { host, agent } = await start();
    await host.request("agent.send", { ...agent, runId: "r3", message: { text: "cancel" }, options: {} });
    await expect(host.request("run.steer", { runId: "r3", text: "also this" })).resolves.toBe("queued");
    await host.request("run.cancel", { runId: "r3" });
  });

  it("forwards reconnect state only to an observing run", async () => {
    const { host, agent } = await start();
    await host.request("agent.send", {
      ...agent, runId: "r4", message: { text: "connection" }, options: {},
      observers: { connection: true },
    });
    await host.next((event) => event.ev === "run.streamEnd" && event.runId === "r4");
    expect(host.events.filter((event) => event.ev === "run.connection").map((event) => event.state))
      .toEqual(["reconnecting", "connected"]);
    // Without the observer the host passes no callback: the stub would throw.
    await expect(host.request("agent.send", { ...agent, runId: "r5", message: { text: "connection" }, options: {} }))
      .rejects.toThrow();
  });

  it("asks the engine about an MCP sign-in and answers Cursor with its decision", async () => {
    const { host, agent } = await start();
    const sending = host.request("agent.send", {
      ...agent, runId: "r6", message: { text: "elicit" }, options: {},
      observers: { elicitation: true },
    });
    const asked = await host.next((event) => event.ev === "run.elicitation");
    expect(asked.request).toEqual({
      serverName: "linear", toolName: "list_issues", url: "https://linear.example/oauth?state=synthetic",
      host: "linear.example", message: "Sign in to Linear",
    });
    await host.request("elicitation.respond", { elicitationId: asked.elicitationId, action: "accept" });
    await sending;
    await expect(host.request("run.wait", { runId: "r6" })).resolves.toMatchObject({ result: "accept" });
  });

  it("declines an MCP sign-in when the engine is not observing", async () => {
    const { host, agent } = await start();
    await host.request("agent.send", { ...agent, runId: "r7", message: { text: "elicit" }, options: {} });
    await expect(host.request("run.wait", { runId: "r7" })).resolves.toMatchObject({ result: "decline" });
    expect(host.events.some((event) => event.ev === "run.elicitation")).toBe(false);
  });

  it("asks the engine about a tool approval and answers Cursor with its decision", async () => {
    const { host, agent } = await start();
    const sending = host.request("agent.send", {
      ...agent, runId: "r20", message: { text: "approve" }, options: {},
      observers: { toolApproval: true },
    });
    const asked = await host.next((event) => event.ev === "run.toolApproval");
    expect(asked.request).toEqual({
      kind: "write", toolCallId: "call-2", path: "/repo/a.ts", isNewFile: false, diff: "-a\n+b", reason: "Auto-review flagged it",
    });
    await host.request("approval.respond", { approvalId: asked.approvalId, decision: { kind: "approved", interrupt: true } });
    await sending;
    await expect(host.request("run.wait", { runId: "r20" })).resolves.toMatchObject({ result: JSON.stringify({ kind: "approved" }) });
  });

  it("rejects a tool approval on any answer but approved, and asks nothing when not observing", async () => {
    const { host, agent } = await start();
    const sending = host.request("agent.send", {
      ...agent, runId: "r21", message: { text: "approve" }, options: {},
      observers: { toolApproval: true },
    });
    const asked = await host.next((event) => event.ev === "run.toolApproval");
    await host.request("approval.respond", { approvalId: asked.approvalId, decision: { kind: "yes" } });
    await sending;
    await expect(host.request("run.wait", { runId: "r21" })).resolves.toMatchObject({
      result: JSON.stringify({ kind: "rejected", reason: "The person declined this action." }),
    });
    await host.request("agent.send", { ...agent, runId: "r22", message: { text: "approve" }, options: {} });
    await expect(host.request("run.wait", { runId: "r22" })).resolves.toMatchObject({ result: "unset" });
    expect(host.events.filter((event) => event.ev === "run.toolApproval")).toHaveLength(1);
  });

  it("withdraws a tool approval Cursor abandons and rejects it", async () => {
    const { host, agent } = await start();
    const sending = host.request("agent.send", {
      ...agent, runId: "r23", message: { text: "approve-abort" }, options: {},
      observers: { toolApproval: true },
    });
    const asked = await host.next((event) => event.ev === "run.toolApproval");
    const settled = await host.next((event) => event.ev === "run.toolApprovalSettled");
    expect(settled).toMatchObject({ runId: "r23", approvalId: asked.approvalId });
    await sending;
    await expect(host.request("run.wait", { runId: "r23" })).resolves.toMatchObject({
      result: JSON.stringify({ kind: "rejected", reason: "This action needs approval and no one approved it." }),
    });
  });

  it("refuses without asking a command too long to show whole", async () => {
    const { host, agent } = await start();
    await host.request("agent.send", {
      ...agent, runId: "r24", message: { text: "approve-long" }, options: {},
      observers: { toolApproval: true },
    });
    await expect(host.request("run.wait", { runId: "r24" })).resolves.toMatchObject({
      result: JSON.stringify({ kind: "rejected", reason: "This action needs approval and no one approved it." }),
    });
    expect(host.events.some((event) => event.ev === "run.toolApproval" && event.runId === "r24")).toBe(false);
  });

  it("carries rate-limit and blocked-server details across the boundary", async () => {
    const { host, agent } = await start();
    const limited = await host.request("agent.send", { ...agent, runId: "r8", message: { text: "rate-limit" }, options: {} })
      .catch((error: { error: Message }) => error.error);
    expect(limited).toEqual({
      message: "Too many requests", name: "RateLimitError", status: 429, code: "resource_exhausted",
      isRetryable: true, retryAfterMs: 42_000, rateLimit: { limit: 50, remaining: 0, reset: 1_900_000_000 },
    });
    const blocked = await host.request("agent.send", { ...agent, runId: "r9", message: { text: "blocked" }, options: {} })
      .catch((error: { error: Message }) => error.error);
    expect(blocked).toMatchObject({
      name: "InlineMcpServersBlockedError",
      servers: [{ name: "linear", reason: "not_allowlisted", message: "Not on the team allowlist" }],
    });
  });

  it("continues an interrupted turn without sending a prompt or a mode", async () => {
    const { host, agent } = await start();
    await host.request("agent.resumeTurn", {
      ...agent, runId: "r10", options: { mode: "agent", model: { id: "composer-2.5" }, local: { force: true } },
    });
    const result = await host.request<{ result: string }>("run.wait", { runId: "r10" });
    expect(JSON.parse(result.result)).toEqual(["local", "model"]);
  });

  it("keeps ambient Cursor credential sources out of the SDK and enables diagnostics only on request", async () => {
    const plain = new Host({
      GROK_BUILD_API_KEY: "synthetic-grok",
      grok_build_other: "synthetic",
      CURSOR_API_KEY: "synthetic-cursor",
      CURSOR_API_KEY_FILE: "/nonexistent/synthetic-key-file",
      CURSOR_SERVICE_ACCOUNT_KEY: "synthetic-service-account",
      CURSOR_AGENT_SOCKET: "/nonexistent/synthetic.sock",
    });
    hosts.push(plain);
    await plain.ready;
    const reported = await plain.request<{ agentId: string }>("agent.create", { report: true });
    expect(JSON.parse(reported.agentId)).toEqual({ grok: null, grokLower: null, cursor: "synthetic-cursor", ambient: [], diagnosticLogs: "unset" });
    const diagnostic = new Host({ ZEROS_CURSOR_SDK_DIAGNOSTICS: "1" });
    hosts.push(diagnostic);
    await diagnostic.ready;
    const enabled = await diagnostic.request<{ agentId: string }>("agent.create", { report: true });
    expect(JSON.parse(enabled.agentId).diagnosticLogs).toBe("true");
  });
});
