import { withoutOwnGitLogin } from "../../../git-login";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  listeners: new Map<string, Set<(params: unknown) => void>>(),
  boots: [] as Array<Record<string, unknown>>,
  threads: [] as Array<Record<string, unknown>>,
  runTurn: vi.fn(),
  request: vi.fn(),
  dispose: vi.fn(async () => {}),
}));

vi.mock("../app-server", () => ({
  bootCodexAppServerRuntime: vi.fn(async (opts: Record<string, unknown>) => {
    native.boots.push(opts);
    return {
      initializeResponse: { userAgent: "codex_cli 0.175.0", codexHome: "/tmp", platformFamily: "unix", platformOs: "linux" },
      cliVersion: "0.175.0", binarySource: { source: "path", path: "codex" },
      child: { pid: 1234, killed: false },
      startThread: async (params: Record<string, unknown>) => {
        native.threads.push(params);
        return { threadId: "thread-host", model: "gpt-5.5", raw: {} };
      },
      runTurn: native.runTurn,
      interruptTurn: vi.fn(async () => {}),
      request: native.request,
      requestTyped: native.request,
      onNotification: (method: string, handler: (params: unknown) => void) => {
        const listeners = native.listeners.get(method) ?? new Set();
        listeners.add(handler); native.listeners.set(method, listeners);
        return () => listeners.delete(handler);
      },
      dispose: native.dispose,
    };
  }),
}));
vi.mock("../../session-paths", () => ({
  ensureSessionDir: vi.fn(async () => ({ root: "/tmp/s", env: "/tmp/s/env", log: "/tmp/s/log", telemetry: "/tmp/s/tel" })),
  writeSessionMeta: vi.fn(async () => {}), removeSessionDir: vi.fn(async () => {}),
}));

import { CodexAppServerAdapter, modePolicyFor } from "../app-server-adapter";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { codexHostSandboxArgs } from "../host-sandbox";
import { hostProjectRoots } from "../../shared/host-project-roots";

const adapters: CodexAppServerAdapter[] = [];
const notify = (method: string, params: unknown) => native.listeners.get(method)?.forEach(handler => handler(params));
const DENIED = ["/host/profile", "/home/person/.netrc"];

beforeEach(() => {
  native.listeners.clear(); native.dispose.mockClear(); native.boots.length = 0; native.threads.length = 0;
  native.runTurn.mockReset().mockImplementation(async (_params, options) => {
    options.onTurnStarted("turn-1", "inProgress");
    notify("turn/started", { threadId: "thread-host", turn: { id: "turn-1", status: "inProgress" } });
    notify("turn/completed", { threadId: "thread-host", turn: { id: "turn-1", status: "completed" } });
    return { turnId: "turn-1", status: "completed", raw: {} };
  });
  native.request.mockReset().mockImplementation(async (method: string) =>
    method === "config/read" ? { config: {} } : method === "model/list" || method === "skills/list" ? { data: [] } : {});
});
afterEach(async () => { await Promise.all(adapters.splice(0).map(adapter => adapter.dispose())); });

async function turn(host: boolean | "open", mode: string, env: Record<string, string> = {}) {
  const adapter = new CodexAppServerAdapter({
    projectRoot: "/tmp/proj", mcpServers: [], sessionDirRoot: "/tmp/sessions",
    emit: { onSessionUpdate: vi.fn(), onPermissionRequest: vi.fn(), onQuestionRequest: vi.fn(), onAgentStderr: vi.fn(), onAgentExit: vi.fn() },
    ...(host ? { personAnswersPermissions: true, onHost: true, ...(host !== "open" && { hostSandboxDenied: () => DENIED }) } : {}),
  });
  adapters.push(adapter);
  const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { OPENAI_MODEL: "gpt-5.5", ZEROS_PERMISSION_MODE: mode, ...env } });
  await adapter.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "Work" }] });
  return { boot: native.boots.at(-1)!, thread: native.threads.at(-1)!, turn: native.runTurn.mock.calls.at(-1)![0] as Record<string, unknown> };
}

describe("a remote host's Codex sandbox", () => {
  it("runs Ask First under the host's network profile, with the host's own approval policy", async () => {
    const { boot, thread, turn: params } = await turn(true, "ask");
    expect(boot.configArgs).toEqual(codexHostSandboxArgs(DENIED, "/tmp/proj"));
    expect(thread).toMatchObject({ permissions: "zeros-host-ask", approvalPolicy: "untrusted" });
    expect(thread).not.toHaveProperty("sandbox");
    expect(params).toMatchObject({ permissions: "zeros-host-ask", approvalPolicy: "untrusted" });
    expect(params).not.toHaveProperty("sandboxPolicy");
  });

  it.each([["auto-edit", "zeros-host"], ["full-access", "zeros-host"], ["read-only", "zeros-host-read"]])(
    "keeps network off in %s, where a command can run without a person approving it", async (mode, profile) => {
      const { thread, turn: params } = await turn(true, mode);
      expect(thread.permissions).toBe(profile);
      expect(params.permissions).toBe(profile);
    });

  it("runs Full access as in Local for a person who chose it, but keeps the Git login it was given", async () => {
    const { boot, thread, turn: params } = await turn("open", "full-access", withoutOwnGitLogin());
    expect(thread).toMatchObject({ sandbox: "danger-full-access", approvalPolicy: "never" });
    expect(params).toMatchObject({ sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never" });
    expect([thread, params].some(sent => "permissions" in sent)).toBe(false);
    const args = (boot.configArgs as string[]).join("\n");
    expect(args).toContain("shell_environment_policy.set=");
    expect(args).not.toContain("default_permissions");
  });

  it("leaves Local's sandbox modes and launch exactly as they were", async () => {
    for (const mode of ["ask", "auto-edit", "full-access", "read-only"] as const) {
      const { boot, thread, turn: params } = await turn(false, mode);
      expect(boot).not.toHaveProperty("configArgs");
      expect(thread).toMatchObject({ sandbox: modePolicyFor(mode).sandboxMode, approvalPolicy: modePolicyFor(mode).approvalPolicy });
      expect(thread).not.toHaveProperty("permissions");
      expect(params).toMatchObject({ sandboxPolicy: modePolicyFor(mode).sandboxPolicy, approvalPolicy: modePolicyFor(mode).approvalPolicy });
      expect(params).not.toHaveProperty("permissions");
    }
  });
});

describe("Stop on a remote host", () => {
  /** A turn that starts `call_2` beside what an earlier turn left running, and then ends as `status`. */
  async function stopped(host: boolean, status: string, terminate = async () => ({ terminated: true })) {
    const listed = [{ itemId: "call_1", processId: "1" }, { itemId: "call_2", processId: "2" }];
    native.request.mockImplementation(async (method: string) => method === "config/read" ? { config: {} }
      : method === "thread/backgroundTerminals/list" ? { data: listed, nextCursor: null } : method === "thread/backgroundTerminals/terminate" ? terminate() : { data: [] });
    native.runTurn.mockImplementation(async (_params, options) => {
      options.onTurnStarted("turn-2", "inProgress");
      notify("item/started", { threadId: "thread-host", turnId: "turn-1", item: { type: "commandExecution", id: "call_1" } });
      notify("turn/started", { threadId: "thread-host", turn: { id: "turn-2", status: "inProgress" } });
      notify("item/started", { threadId: "thread-host", turnId: "turn-2", item: { type: "commandExecution", id: "call_2" } });
      notify("turn/completed", { threadId: "thread-host", turn: { id: "turn-2", status } });
      return { turnId: "turn-2", status: status === "interrupted" ? "cancelled" : status, raw: {} };
    });
    await turn(host, "ask");
    await new Promise(resolve => setImmediate(resolve));
    return native.request.mock.calls.filter(([method]) => method === "thread/backgroundTerminals/terminate").map(([, params]) => params);
  }

  it("ends the command the stopped turn started, and not one an earlier turn left running", async () => {
    expect(await stopped(true, "interrupted")).toEqual([{ threadId: "thread-host", processId: "2" }]);
  });

  it.each([["after a turn that ended by itself", true, "completed"], ["in Local, which shows them", false, "interrupted"]] as const)("leaves commands running %s", async (_when, host, status) => {
    expect(await stopped(host, status)).toEqual([]);
  });

  it("ends the session when Codex doesn't say that the command ended", async () => {
    await stopped(true, "interrupted", async () => { throw new Error("timed out"); });
    expect(native.dispose).toHaveBeenCalledOnce();
  });
});

describe("codexHostSandboxArgs", () => {
  /** What each profile hides, for a checkout at `/home/a/.zeros/workspaces/w`. */
  const hides = (...denied: string[]) => Object.fromEntries(codexHostSandboxArgs(denied, "/home/a/.zeros/workspaces/w", "linux").flatMap(arg => {
    const [, id, table] = /^permissions\.([\w-]+)\.filesystem=(.*)$/.exec(arg) ?? [];
    return id ? [[id, [...table!.matchAll(/"([^"]+)"="none"/g)].map(match => match[1])]] : [];
  }));

  it("names a folder hidden inside another one only once, and one that only begins the same", () => {
    const both = ["/home/a/.zeros", "/home/a/.zeros-cli-dev"];
    expect(hides("/home/a/.zeros/data", ...both, "/home/a/.zeros/data/host.db")).toEqual({ "zeros-host-ask": both, "zeros-host": both, "zeros-host-read": both });
  });

  it("still names what is hidden in the checkout, wherever that is opened again inside a hidden folder", () => {
    const login = "/home/a/.zeros/workspaces/w/login", open = ["/home/a/.zeros", login];
    expect(hides("/home/a/.zeros", login)).toEqual({ "zeros-host-ask": open, "zeros-host": open, "zeros-host-read": ["/home/a/.zeros"] });
    expect(hides("/home/a/.zeros", login, login + "/key")["zeros-host-ask"]).toEqual(open);
  });

  it("hides each denied path in every profile, opens network only in Ask, and untrusts the checkout and its repository", () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "zeros-codex-args-")));
    try {
      const checkout = path.join(root, "profile", "workspaces", "a");
      const admin = path.join(root, "repo", ".git", "worktrees", "a");
      mkdirSync(checkout, { recursive: true });
      mkdirSync(admin, { recursive: true });
      writeFileSync(path.join(checkout, ".git"), `gitdir: ${admin}\n`);
      writeFileSync(path.join(admin, "commondir"), "../..\n");
      expect(hostProjectRoots(checkout)).toEqual([checkout, path.join(root, "repo")]);
      const args = codexHostSandboxArgs([path.join(root, "profile"), '/odd "name"'], checkout, "linux");
      const values = args.filter((_, index) => index % 2 === 1);
      const repoGit = JSON.stringify(path.join(root, "repo", ".git"));
      const hidden = `${JSON.stringify(path.join(root, "profile"))}="none","/odd \\"name\\""="none"`;
      expect(values).toEqual([
        `permissions.zeros-host-ask.filesystem={"/"="read",${hidden},":workspace_roots"="write",":tmpdir"="write","/tmp"="write",${JSON.stringify(path.join(checkout, ".git"))}="read",${repoGit}="read"}`,
        "permissions.zeros-host-ask.network.enabled=true",
        `permissions.zeros-host.filesystem={"/"="read",${hidden},":workspace_roots"="write",":tmpdir"="write","/tmp"="write",${JSON.stringify(path.join(checkout, ".git"))}="read",${repoGit}="read"}`,
        `permissions.zeros-host-read.filesystem={"/"="read",${hidden}}`,
        'default_permissions="zeros-host-read"',
        `projects={${JSON.stringify(checkout)}={trust_level="untrusted"},${JSON.stringify(path.join(root, "repo"))}={trust_level="untrusted"}}`,
      ]);
      expect(args.filter((_, index) => index % 2 === 0).every(flag => flag === "-c")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names Windows' root as Codex's `:root` and leaves out `/tmp`, which aren't absolute paths there", () => {
    const values = codexHostSandboxArgs(["C:\\Users\\h\\profile"], "C:\\Users\\h\\profile\\workspaces\\a", "win32")
      .filter(value => value.includes(".filesystem="));
    expect(values).toHaveLength(3);
    for (const value of values) {
      expect(value).toContain('={":root"="read","C:\\\\Users\\\\h\\\\profile"="none"');
      expect(value).not.toContain('"/"');
      expect(value).not.toContain('"/tmp"');
    }
  });
});
