import { withoutOwnGitLogin } from "../../../git-login";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  listeners: new Map<string, Set<(params: unknown) => void>>(),
  boots: [] as Array<Record<string, unknown>>,
  threads: [] as Array<Record<string, unknown>>,
  runTurn: vi.fn(),
  request: vi.fn(),
  resumed: [] as string[],
  respond: vi.fn(),
  dispose: vi.fn(async () => {}),
  interrupt: vi.fn(async () => {}),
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
      resumeThread: async ({ threadId }: { threadId: string }) => {
        native.resumed.push(threadId);
        return { threadId, model: "gpt-5.5", raw: {} };
      },
      respondToPermission: native.respond,
      runTurn: native.runTurn,
      interruptTurn: native.interrupt,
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
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { codexHostHidden, codexHostSandboxArgs } from "../host-sandbox";
import { hostProjectRoots } from "../../shared/host-project-roots";

const adapters: CodexAppServerAdapter[] = [];
const notify = (method: string, params: unknown) => native.listeners.get(method)?.forEach(handler => handler(params));
const DENIED = ["/host/profile", "/home/person/.netrc"];

beforeEach(() => {
  native.listeners.clear(); native.dispose.mockClear(); native.boots.length = 0; native.threads.length = 0; native.resumed.length = 0; native.respond.mockClear(); native.interrupt.mockClear();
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
      if (mode === "full-access") expect([thread.approvalPolicy, params.approvalPolicy]).toEqual(["never", "never"]);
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

  it("asks the person in Approve for me about whatever Codex asks", async () => {
    const asked = async (method: string, params: object) => {
      const onPermissionRequest = vi.fn(), respondToPermission = vi.fn();
      const adapter = new CodexAppServerAdapter({
        projectRoot: "/tmp/proj", mcpServers: [], sessionDirRoot: "/tmp/sessions",
        emit: { onSessionUpdate: vi.fn(), onPermissionRequest, onQuestionRequest: vi.fn(), onAgentStderr: vi.fn(), onAgentExit: vi.fn() },
        personAnswersPermissions: true, onHost: true, hostSandboxDenied: () => DENIED,
      });
      adapters.push(adapter);
      await adapter.newSession({ cwd: "/tmp/proj", env: { OPENAI_MODEL: "gpt-5.5", ZEROS_PERMISSION_MODE: "auto-edit" } });
      const runtime = (adapter as unknown as { sessions: Map<string, { runtime: object }> }).sessions.values().next().value!.runtime;
      Object.assign(runtime, { respondToPermission });
      (native.boots.at(-1) as { onApprovalRequest(request: object): void }).onApprovalRequest({ permissionId: "p", rpcRequestId: 1, method, params: { threadId: "thread-host", itemId: "i", ...params } });
      return [respondToPermission.mock.calls.length, onPermissionRequest.mock.calls[0]?.[2].autoResolution];
    };
    const patch = { reason: null, grantRoot: null }, command = { command: "npm test", reason: "May I?", availableDecisions: ["accept", "cancel"] };
    expect(await asked("item/fileChange/requestApproval", patch)).toEqual([0, undefined]);
    expect(await asked("item/commandExecution/requestApproval", command)).toEqual([0, undefined]);
  });

  describe("a command that Codex asks about", () => {
    const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "zeros-codex-record-"))), record = path.join(dir, "rollout.jsonl");
    writeFileSync(record, `${JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "i", arguments: JSON.stringify({ cmd: "make", sandbox_permissions: "require_escalated" }) } })}\n`);
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const reads = (read: () => Promise<object>) => {
      const others = native.request.getMockImplementation()!;
      native.request.mockImplementation((method: string) => method === "thread/read" ? read() : others(method));
    };
    async function ask(onHost: boolean, method = "item/commandExecution/requestApproval", more: object = {}) {
      const onPermissionRequest = vi.fn(), respondToPermission = vi.fn();
      const adapter = new CodexAppServerAdapter({ projectRoot: "/tmp/proj", mcpServers: [], sessionDirRoot: "/tmp/sessions",
        emit: { onSessionUpdate: vi.fn(), onPermissionRequest, onQuestionRequest: vi.fn(), onAgentStderr: vi.fn(), onAgentExit: vi.fn() }, ...(onHost && { personAnswersPermissions: true, onHost: true, hostSandboxDenied: () => DENIED }) });
      adapters.push(adapter);
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { OPENAI_MODEL: "gpt-5.5", ZEROS_PERMISSION_MODE: "ask" } });
      Object.assign((adapter as unknown as { sessions: Map<string, { runtime: object }> }).sessions.values().next().value!.runtime, { respondToPermission });
      native.request.mockClear();
      const boot = native.boots.at(-1) as { onApprovalRequest(request: object): void; onApprovalSettled(id: string): void };
      boot.onApprovalRequest({ permissionId: "p", rpcRequestId: 1, method, params: { kind: "command", threadId: "thread-sub", itemId: "i", command: "make", availableDecisions: ["accept", "cancel"], ...more } });
      return { onPermissionRequest, respondToPermission, boot, adapter, session, read: () => native.request.mock.calls.filter(([name]) => name === "thread/read") };
    }

    it("is read up in the record of the conversation that asks, before the person's card, and in Local not at all", async () => {
      reads(async () => ({ thread: { path: record } }));
      const host = await ask(true);
      await vi.waitFor(() => expect(host.onPermissionRequest).toHaveBeenCalledOnce());
      expect(host.onPermissionRequest.mock.calls[0]![2]).toMatchObject({ contextItems: ["Runs outside the agent's sandbox."], host: { contained: false } });
      expect(host.read()).toEqual([["thread/read", { threadId: "thread-sub", includeTurns: false }, { timeoutMs: 1_000 }]]);
      const local = await ask(false);
      expect(local.onPermissionRequest.mock.calls[0]![2]).not.toHaveProperty("contextItems"); expect(local.read()).toEqual([]);
      const wider = await ask(true, undefined, { cwd: "/tmp/proj", additionalPermissions: { network: null, fileSystem: { read: null, write: ["/tmp/other"] } } });
      await vi.waitFor(() => expect(wider.onPermissionRequest.mock.calls[0]?.[2].contextItems).toEqual(["Write · ../other", "Runs outside the agent's sandbox."]));
      // A patch says itself what it writes.
      const patch = await ask(true, "item/fileChange/requestApproval"); expect([patch.onPermissionRequest.mock.calls.length, patch.read()]).toEqual([1, []]);
    });

    it("still gets its card when Codex can't be asked, and none once the question was taken back", async () => {
      reads(async () => { throw new Error("gone"); });
      const host = await ask(true);
      await vi.waitFor(() => expect(host.onPermissionRequest.mock.calls[0]?.[2].contextItems).toEqual(["Codex didn't say whether this stays in its sandbox."]));
      let answer!: (value: object) => void; reads(() => new Promise(resolve => { answer = resolve; }));
      const late = await ask(true); late.boot.onApprovalSettled("p"); answer({ thread: { path: record } });
      await new Promise(resolve => setTimeout(resolve, 50)); expect(late.onPermissionRequest).not.toHaveBeenCalled();
    });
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

describe("what lies beside a remote host's checkout", () => {
  let root: string, checkout: string;
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "zeros-codex-beside-")));
    checkout = path.join(root, "workspaces", "a");
    mkdirSync(checkout, { recursive: true });
    mkdirSync(path.join(root, "data"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function host(more: object = {}) {
    const onPermissionRequest = vi.fn(), updates: { code?: string }[] = [];
    const adapter = new CodexAppServerAdapter({
      projectRoot: root, mcpServers: [], sessionDirRoot: "/tmp/sessions", personAnswersPermissions: true, hostSandboxDenied: () => [root], ...more,
      emit: { onSessionUpdate: (_agent, { update }) => { updates.push(update as never); }, onPermissionRequest, onQuestionRequest: vi.fn(), onAgentStderr: vi.fn(), onAgentExit: vi.fn() },
    });
    adapters.push(adapter);
    const { session } = await adapter.newSession({ cwd: checkout, env: { OPENAI_MODEL: "gpt-5.5", ZEROS_PERMISSION_MODE: "ask" }, authenticationContext: "account" });
    return { onPermissionRequest, updates, send: () => adapter.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "Work" }] }) };
  }
  const hidden = () => (native.boots.at(-1)!.configArgs as string[]).filter(arg => arg.startsWith("permissions.zeros-host.filesystem=")).join();

  it.skipIf(process.platform === "win32")("starts Codex again with the same conversation when another checkout has come since, or on Linux when one is gone, and only then", async () => {
    const { send } = await host();
    await send(); await send();
    expect(native.boots).toHaveLength(1);
    const late = path.join(root, "workspaces", "b");
    mkdirSync(late);
    await send(); await send();
    expect(native.boots).toHaveLength(2);
    expect(native.resumed).toEqual(["thread-host"]);
    expect(hidden()).toContain(`${JSON.stringify(late)}="none"`);
    rmSync(late, { recursive: true });
    await send(); await send();
    const linux = process.platform === "linux";
    expect(native.boots).toHaveLength(linux ? 3 : 2);
    expect(hidden().includes(late)).toBe(!linux);
  });

  it.skipIf(process.platform === "win32")("doesn't start Codex again before it has written the conversation down", async () => {
    const { send } = await host();
    mkdirSync(path.join(root, "workspaces", "b"));
    await send();
    expect([native.boots.length, native.resumed]).toEqual([1, []]);
    await send();
    expect([native.boots.length, native.resumed]).toEqual([2, ["thread-host"]]);
  });

  it("says no to a command whose card can't be shown", async () => {
    const { onPermissionRequest, send } = await host({ onHost: true });
    await send();
    onPermissionRequest.mockImplementation(() => { throw new Error("database or disk is full"); });
    const ask = native.boots[0]!.onApprovalRequest as (request: unknown) => void;
    ask({ permissionId: "p9", method: "item/commandExecution/requestApproval", params: { threadId: "thread-host", turnId: "turn-1", itemId: "p9", command: "rm -rf dist", cwd: checkout } });
    await vi.waitFor(() => expect(onPermissionRequest).toHaveBeenCalled(), 3_000);
    expect(native.respond.mock.calls).toEqual([["p9", { decision: "decline" }]]);
  });

  it.skipIf(process.platform === "win32")("answers no for a command whose folder is hidden, and asks about one in the checkout", async () => {
    const { onPermissionRequest, send } = await host();
    await send();
    const ask = native.boots[0]!.onApprovalRequest as (request: unknown) => void;
    const request = (permissionId: string, cwd: string) => ask({ permissionId, method: "item/commandExecution/requestApproval", params: { threadId: "thread-host", turnId: "turn-1", itemId: permissionId, command: "rm -rf dist", cwd } });
    request("p1", path.join(root, "data", "deep"));
    expect(native.respond.mock.calls).toEqual([["p1", { decision: "decline" }]]);
    expect(onPermissionRequest).not.toHaveBeenCalled();
    request("p2", path.join(checkout, "src"));
    expect(native.respond).toHaveBeenCalledOnce();
    expect(onPermissionRequest).toHaveBeenCalledOnce();
  });

  it.skipIf(process.platform === "win32")("ends the turn, a subagent's too, when Codex's checker is asked about a command whose folder is hidden", async () => {
    const { updates, send } = await host();
    const review = (threadId: string, turnId: string, action: object) => notify("item/autoApprovalReview/started", {
      threadId, turnId, reviewId: "review", startedAtMs: 1, targetItemId: "item", review: { status: "inProgress", riskLevel: null, userAuthorization: null, rationale: null }, action });
    const data = path.join(root, "data", "deep");
    native.runTurn.mockImplementationOnce(async (_params, options) => {
      options.onTurnStarted("turn-1", "inProgress");
      review("thread-host", "turn-1", { type: "command", source: "unifiedExec", command: "pwd", cwd: path.join(checkout, "src") });
      review("thread-host", "turn-1", { type: "mcpToolCall", server: "a", toolName: "b" });
      expect(native.interrupt).not.toHaveBeenCalled();
      review("thread-child", "turn-child", { type: "command", source: "unifiedExec", command: "pwd", cwd: data });
      review("thread-host", "turn-1", { type: "execve", source: "shell", program: "pwd", argv: [], cwd: data });
      notify("turn/completed", { threadId: "thread-host", turn: { id: "turn-1", status: "interrupted" } });
      return { turnId: "turn-1", status: "cancelled", raw: {} };
    });
    expect(await send()).toMatchObject({ stopReason: "refusal" });
    expect(native.interrupt.mock.calls).toEqual([["thread-child", "turn-child"], ["thread-host", "turn-1"]]);
    expect(updates.flatMap(({ code }) => code ?? [])).toEqual(["subagent_folder_hidden", "command_folder_hidden"]);
    expect(await send()).toMatchObject({ stopReason: "end_turn" });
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
  let home: string, checkout: string;
  beforeEach(() => {
    home = realpathSync.native(mkdtempSync(path.join(tmpdir(), "zeros-codex-hidden-")));
    checkout = path.join(home, ".zeros", "workspaces", "w");
    for (const dir of [checkout, path.join(home, ".zeros", "data"), path.join(home, ".zeros", "workspaces", "other"), path.join(home, ".zeros-cli-dev")]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(home, ".zeros", "unlock-key"), "");
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const at = (...names: string[]) => path.join(home, ...names);

  /** What each profile hides, named from the home folder. */
  const hides = (platform: NodeJS.Platform, ...denied: string[]) => Object.fromEntries(codexHostSandboxArgs(denied, checkout, platform).flatMap(arg => {
    const [, id, table] = /^permissions\.([\w-]+)\.filesystem=(.*)$/.exec(arg) ?? [];
    return id ? [[id, [...table!.matchAll(/"([^"]+)"="none"/g)].map(match => path.relative(home, match[1]!))]] : [];
  }));
  const all = (...entries: string[]) => ({ "zeros-host-ask": entries, "zeros-host": entries, "zeros-host-read": entries });

  it.each(["linux", "darwin"] as const)("on %s never hides a folder that holds the checkout, but everything beside the way to it", platform => {
    symlinkSync(home, at(".zeros", "link"));
    expect(hides(platform, at(".zeros"), at(".zeros", "data", "host.db"), at(".zeros-cli-dev")))
      .toEqual(all(".zeros-cli-dev", ".zeros/data", ".zeros/unlock-key", ".zeros/workspaces/other"));
  });

  it("names a folder hidden inside another one only once, and one that only begins the same", () => {
    mkdirSync(at(".zeros", "data-2"));
    expect(hides("linux", at(".zeros", "data", "x"), at(".zeros", "data"), at(".zeros", "data-2"))).toEqual(all(".zeros/data", ".zeros/data-2"));
  });

  it("names on Linux only what exists, by where it lies, and on a Mac each path as given", () => {
    for (const dir of [".aws", ".config/gh"]) mkdirSync(at("elsewhere", dir), { recursive: true });
    symlinkSync(at("elsewhere", ".aws"), at(".aws"));
    symlinkSync(at("elsewhere", ".config"), at(".config"));
    symlinkSync(at("nowhere"), at(".gnupg"));
    const given = [".aws", "elsewhere/.aws", ".config/gh", "elsewhere/.config/gh", ".gnupg", ".netrc", ".azure/cli"];
    expect(hides("linux", ...given.map(name => at(name)))).toEqual(all("elsewhere/.aws", "elsewhere/.config/gh"));
    expect(hides("darwin", ...given.map(name => at(name)))).toEqual(all(...given));
  });

  // On Linux its sandbox starts Codex once more inside: with all of the folder hidden no command ran.
  it("on Linux leaves the folder with this session's own Codex in sight, and names what lies beside it, but not what comes and goes in there", () => {
    const own = at(".zeros-host"), codex = path.join(own, "agent-runtimes", "codex", "1", "bin", "codex"), named = (platform: NodeJS.Platform, program?: string) =>
      codexHostHidden([own, at(".zeros-cli-dev")], checkout, platform, program).map(entry => path.relative(home, entry));
    for (const dir of [path.dirname(codex), path.join(own, "antigravity")]) mkdirSync(dir, { recursive: true });
    for (const file of [codex, path.join(own, "agents.json"), path.join(own, "agent-runtimes", "claude.lock")]) writeFileSync(file, "");
    symlinkSync(codex, at("codex"));
    const beside = [".zeros-host/agents.json", ".zeros-host/antigravity", ".zeros-cli-dev"];
    expect(named("linux", codex)).toEqual(beside);
    expect(named("linux", at("codex"))).toEqual(beside);
    expect(named("linux", "/usr/bin/codex")).toEqual([".zeros-host", ".zeros-cli-dev"]);
    expect(named("linux")).toEqual([".zeros-host", ".zeros-cli-dev"]);
    expect(named("darwin", codex)).toEqual([".zeros-host", ".zeros-cli-dev"]);
  });

  it("still names what is hidden in the checkout", () => {
    const login = path.join(checkout, "login"), named = ".zeros/workspaces/w/login";
    mkdirSync(login);
    expect(hides("linux", at(".zeros"), login, path.join(login, "key"))["zeros-host"]).toEqual([named, ".zeros/data", ".zeros/unlock-key", ".zeros/workspaces/other"]);
  });

  it("hides each denied path in every profile, opens network only in Ask, and untrusts the checkout and its repository", () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "zeros-codex-args-")));
    try {
      const checkout = path.join(root, "profile", "workspaces", "a");
      const admin = path.join(root, "repo", ".git", "worktrees", "a");
      mkdirSync(checkout, { recursive: true });
      const odd = path.join(root, 'odd "name"');
      for (const dir of [path.join(root, "profile", "data"), odd]) mkdirSync(dir);
      mkdirSync(admin, { recursive: true });
      writeFileSync(path.join(checkout, ".git"), `gitdir: ${admin}\n`);
      writeFileSync(path.join(admin, "commondir"), "../..\n");
      expect(hostProjectRoots(checkout)).toEqual([checkout, path.join(root, "repo")]);
      const args = codexHostSandboxArgs([path.join(root, "profile"), odd], checkout, "linux");
      const values = args.filter((_, index) => index % 2 === 1);
      const repoGit = JSON.stringify(path.join(root, "repo", ".git"));
      const hidden = `${JSON.stringify(odd)}="none",${JSON.stringify(path.join(root, "profile", "data"))}="none"`;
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
