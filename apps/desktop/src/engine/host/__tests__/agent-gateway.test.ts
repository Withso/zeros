import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptResponse, RequestPermissionResponse, StopReason } from "@zeros/protocol/agent-events";
import type { AgentAdapter, AgentGatewayEvents } from "../../agents/types";
import { resetLoginShellPathForTests } from "../../agents/adapters/shared/login-shell-path";
import { closeState, insertWorkspace, setStateRootForTesting } from "../../git/state";
import type { HostAgentEvent } from "../adapter";
import type { AgentHostPolicy } from "../../agents/host-policy";
import { hostAgentGateway, hostSessionGateway } from "../agent-gateway";
import { hostCursorFiles } from "../host-cursor-files";
import { hostSupervisorScript } from "../supervisor-path";
import { HostAgentInventory } from "../agent-inventory";
import { HostAgentSessions } from "../agent-sessions";
import { HostSignIns } from "../agent-sign-in";
import { searchExecutable } from "../agent-cli";
import { PROVIDER_HOME_VARIABLES, hostProviderHomes } from "../provider-homes";
import { CredentialTripwire } from "../credential-tripwire";

/** The reply a person reads, from the updates a session published. */
function reply(events: HostAgentEvent[], turnId?: string): string {
  return events.flatMap(event => event.kind === "update" && (!turnId || event.turnId === turnId)
    && event.update.sessionUpdate === "agent_message_chunk" && !event.update.parentToolId ? [event.update.text] : []).join("");
}

let root: string;
const stops: Array<() => Promise<void>> = [];

const windows = process.platform === "win32";
/** The host account's own PATH, as a Windows host reads it before the session's is filtered from it. */
let accountPath: string[];

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-host-gateway-")));
  // The host account's PATH includes the checkout and the profile: from its login shell, or on Windows its own.
  const planted = [path.join(root, "checkout", "node_modules", ".bin"), path.join(root, "profile", "bin")];
  if (windows) {
    accountPath = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
    vi.stubEnv("PATH", [...planted, ...accountPath].join(path.delimiter));
  } else {
    const shell = path.join(root, "shell");
    await writeFile(shell, '#!/bin/sh\n/bin/cat "$0.path"\n');
    await chmod(shell, 0o755);
    await writeFile(`${shell}.path`, `${planted.join(":")}:/usr/bin:/bin\n`);
    vi.stubEnv("SHELL", shell);
  }
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", path.join(root, "settings"));
  vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "data"));
  setStateRootForTesting(path.join(root, "state"));
});

afterEach(async () => {
  await Promise.all(stops.splice(0).map(stop => stop()));
  closeState();
  setStateRootForTesting(null);
  resetLoginShellPathForTests();
  vi.unstubAllEnvs();
  await writable(root);
  await rm(root, { recursive: true, force: true });
});

/** The OpenCode adapter installs its permission defaults read-only; without CAP_DAC_OVERRIDE, rm needs its folders writable again. */
async function writable(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true }))
    if (entry.isDirectory()) await writable(path.join(dir, entry.name));
}

async function checkoutAndRuntime(name: string, script: string | null) {
  const checkout = path.join(root, "checkout");
  await mkdir(path.join(checkout, "node_modules", ".bin"), { recursive: true });
  await mkdir(path.join(root, "profile", "bin"), { recursive: true });
  insertWorkspace({
    id: "ws-1", organizationId: null, placement: "local", repoSlug: "repo", repoRoot: checkout, branch: "zeros/a", baseBranch: "main",
    path: checkout, status: "in-progress", createdAt: Date.now(), lastActiveAt: Date.now(), archivedAt: null, stashRef: null,
    prNumber: null, prState: null, prUrl: null, agentId: "fixture",
  });
  // No script: the runtime is this Node itself, which Windows runs as it runs any native CLI.
  const executable = script === null ? realpathSync.native(process.execPath) : path.join(root, name);
  if (script !== null) await writeFile(executable, script, { mode: 0o755 });
  const runtime = {
    provider: "opencode", source: "installed", executable, version: "2.4.4",
    sha256: createHash("sha256").update(await readFile(executable)).digest("hex"),
  } as const;
  return { checkout, runtime };
}

/** An OpenCode adapter stand-in inside the real gateway: it asks before an edit, then replies. */
function fakeAdapter(events: () => AgentGatewayEvents) {
  const starts: Array<{ cwd: string; cliBinary?: string; env: Record<string, string> }> = [];
  const answers: RequestPermissionResponse[] = [];
  let answered!: (response: RequestPermissionResponse) => void;
  let cancelled!: () => void;
  const adapter = {
    agentId: "opencode",
    newSession: async (opts: { cwd: string; cliBinary?: string; env: Record<string, string>; executionId: string }) => {
      starts.push({ cwd: opts.cwd, cliBinary: opts.cliBinary, env: { ...opts.env } });
      return { session: { executionId: opts.executionId, sessionId: opts.executionId }, initialize: {} };
    },
    prompt: async ({ sessionId, turnId }: { sessionId: string; turnId?: string }): Promise<{ stopReason: StopReason; response: PromptResponse }> => {
      const settled = (stopReason: StopReason) => ({ stopReason, response: { stopReason } });
      const emit = events();
      emit.onSessionUpdate("opencode", { sessionId, ...(turnId ? { turnId } : {}), update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Editing notes." },
      } });
      const response = await new Promise<RequestPermissionResponse | "cancelled">(resolve => {
        answered = resolve;
        cancelled = () => resolve("cancelled");
        emit.onPermissionRequest("opencode", "permission-1", {
          sessionId, toolCall: { toolCallId: "edit", title: "Edit notes.md", kind: "edit", rawInput: { filePath: path.join(starts[0]!.cwd, "notes.md") } },
          options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }],
        });
      });
      if (response === "cancelled") return settled("cancelled");
      answers.push(response);
      emit.onSessionUpdate("opencode", { sessionId, ...(turnId ? { turnId } : {}), update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: " Done." },
      } });
      return settled("end_turn");
    },
    respondToPermission: ({ permissionId, response }: { permissionId: string; response: RequestPermissionResponse }) => {
      if (permissionId !== "permission-1") return false;
      answered(response);
      return true;
    },
    cancel: async () => cancelled(),
    endSession: async () => {},
    dispose: async () => {},
  } as unknown as AgentAdapter;
  return { adapter, starts, answers };
}

describe("host sessions through the Local agent gateway", () => {
  it("hides what is Zeros' own from the agent's commands, but for sessions opened without that", () => {
    const profileRoot = path.join(root, "profile"), policy = (open?: boolean) =>
      (hostAgentGateway({ profileRoot, privateRoots: () => [profileRoot], events: { ownRules: (id: string) => id === "mine" } as never }, hostSupervisorScript(), undefined, open) as unknown as { hostPolicy: AgentHostPolicy }).hostPolicy;
    expect([policy().sandboxDenied?.(), policy().privateRoots()]).toEqual([expect.arrayContaining([profileRoot]), [profileRoot]]);
    expect(["mine", "other"].map(id => policy().ownRules?.(id))).toEqual([true, false]);
    expect([policy(true).sandboxDenied, policy(true).privateRoots()]).toEqual([undefined, [profileRoot]]);
  });

  it("opens the pinned runtime in the checkout under the host policy, and routes prompts to the person answering", async () => {
    const { checkout, runtime } = await checkoutAndRuntime("opencode", "#!/bin/sh\nexit 0\n");
    const { executable } = runtime;

    let gatewayEvents!: AgentGatewayEvents;
    let fake!: ReturnType<typeof fakeAdapter>;
    let options!: { personAnswersPermissions: boolean; hostPolicy: unknown };
    const published: HostAgentEvent[] = [];
    const sessions = new HostAgentSessions(events => {
      const gateway = hostAgentGateway({ profileRoot: path.join(root, "profile"), privateRoots: () => [path.join(root, "profile"), checkout], events }, hostSupervisorScript(), hostCursorFiles());
      const internals = gateway as unknown as { events: AgentGatewayEvents; adapters: Map<string, AgentAdapter> } & typeof options;
      gatewayEvents = internals.events;
      options = { personAnswersPermissions: internals.personAnswersPermissions, hostPolicy: internals.hostPolicy };
      fake = fakeAdapter(() => gatewayEvents);
      internals.adapters.set("opencode", fake.adapter);
      return gateway;
    }, () => runtime, event => published.push(event));
    stops.push(() => sessions.stop());

    const turnId = randomUUID();
    expect(sessions.start({ chatId: "chat-1", turnId, provider: "opencode", cwd: checkout, nativeWorkspaceId: "ws-1", prompt: "edit", authorize: () => true }))
      .toBe(true);
    // A turn that ends instead shows how it ended.
    await vi.waitFor(() => expect(published.some(event => event.kind === "permission" || event.kind === "done")).toBe(true), { timeout: 15_000 });
    expect(published.filter(event => event.kind !== "update")).toEqual([expect.objectContaining({ kind: "permission" })]);
    expect(options).toEqual({ personAnswersPermissions: true, hostPolicy: expect.objectContaining({ privateRoots: expect.any(Function) }) });
    expect(fake.starts).toHaveLength(1);
    expect(fake.starts[0]).toMatchObject({ cwd: checkout, cliBinary: executable });
    // Neither the checkout's nor the profile's executables are on the session's PATH.
    if (windows) {
      const entries = fake.starts[0]!.env.PATH!.split(path.delimiter);
      expect(entries.filter(entry => entry.toLowerCase().startsWith(root.toLowerCase()))).toEqual([]);
      expect(entries.length).toBeGreaterThan(0);
      expect(accountPath.map(entry => entry.toLowerCase())).toEqual(expect.arrayContaining(entries.map(entry => entry.toLowerCase())));
    } else {
      expect(fake.starts[0]!.env.PATH).toBe("/usr/bin:/bin");
    }

    const permission = published.find(event => event.kind === "permission")!;
    // The path the provider will change, relative to the checkout with the host's own separator; the provider's own title after it, labeled.
    expect(permission).toEqual({
      kind: "permission", turnId, providerRequestId: "permission-1", title: `Edit: .${path.sep}notes.md\nAgent's description: Edit notes.md`,
    });
    expect(sessions.answer("permission-1", "permission", { decision: "allow" })).toBe(true);
    await vi.waitFor(() => expect(published.at(-1)).toEqual({ kind: "done", turnId, stopReason: "end_turn" }));
    expect(fake.answers).toEqual([{ outcome: { outcome: "selected", optionId: "once" } }]);
    expect(reply(published)).toBe("Editing notes. Done.");

    // A cancel reaches the provider through the gateway.
    const next = randomUUID();
    sessions.start({ chatId: "chat-1", turnId: next, provider: "opencode", cwd: checkout, nativeWorkspaceId: "ws-1", prompt: "again", authorize: () => true });
    await vi.waitFor(() => expect(published.filter(event => event.kind === "permission")).toHaveLength(2));
    expect(sessions.cancel("chat-1", next)).toBe(true);
    await vi.waitFor(() => expect(published.at(-1)).toEqual({ kind: "done", turnId: next, stopReason: "cancelled" }));
    expect(fake.starts).toHaveLength(1);
  });

  // A native runtime, as every Windows CLI is: this Node, which the adapter starts as `<runtime> acp` in the
  // checkout, so Node runs the checkout's `acp` file. A script runtime runs under its `#!` interpreter, which
  // Windows hosts never run.
  it.each(windows ? ["native"] as const : ["native", "script"] as const)("runs the real OpenCode adapter on a pinned %s runtime, against a local ACP agent", async kind => {
    vi.stubEnv("FIXTURE_AUDIT", "1");
    const agent = new URL("../../agents/adapters/acp/__tests__/fake-agent.mjs", import.meta.url);
    const { checkout, runtime } = await checkoutAndRuntime("opencode", kind === "native" ? null
      : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 2.4.4; exit 0; fi\nif [ -r /proc/self/oom_score_adj ]; then cat /proc/self/oom_score_adj > score; fi\nexec "${process.execPath}" "${fileURLToPath(agent)}"\n`);
    if (kind === "native") await writeFile(path.join(checkout, "acp"), `import(${JSON.stringify(agent.href)});\n`);
    const published: HostAgentEvent[] = [];
    const sessions = new HostAgentSessions(events => hostSessionGateway({
      profileRoot: path.join(root, "profile"), privateRoots: () => [path.join(root, "profile"), checkout], events,
    }), () => runtime, event => published.push(event), undefined, undefined, new CredentialTripwire(() => {}));
    stops.push(() => sessions.stop());
    const start = (prompt: string) => {
      const turnId = randomUUID();
      expect(sessions.start({ chatId: "chat-1", turnId, provider: "opencode", cwd: checkout, nativeWorkspaceId: "ws-1", prompt, authorize: () => true }))
        .toBe(true);
      return turnId;
    };
    const done = (turnId: string) => vi.waitFor(() => {
      const event = published.find(entry => entry.kind === "done" && entry.turnId === turnId);
      expect(event).toBeDefined();
      return event;
    }, { timeout: 15_000 });

    const first = start("hello");
    expect(await done(first)).toMatchObject({ stopReason: "end_turn" });
    expect(reply(published, first)).toBe("Hello");
    if (process.platform === "linux" && kind === "script") {
      const host = Number(await readFile("/proc/self/oom_score_adj", "utf8"));
      expect(Number(await readFile(path.join(checkout, "score"), "utf8"))).toBe(Math.max(800, host));
    }

    // The provider asks before an edit; allowing it selects only its once-only choice.
    const gated = start("gate");
    await vi.waitFor(() => expect(published.some(event => event.turnId === gated && event.kind === "permission")).toBe(true), { timeout: 15_000 });
    const permission = published.find(event => event.turnId === gated && event.kind === "permission") as Extract<HostAgentEvent, { kind: "permission" }>;
    expect(permission.title).toBe("Edit\nAgent's description: Edit notes");
    expect(sessions.answer(permission.providerRequestId, "permission", { decision: "allow" })).toBe(true);
    expect(await done(gated)).toMatchObject({ stopReason: "end_turn" });

    // A held turn is cancelled through the provider's own cancel.
    const held = start("hold without output");
    // The agent records each prompt it received in the checkout.
    await vi.waitFor(async () => expect(await readFile(path.join(checkout, "calls.jsonl"), "utf8").catch(() => ""))
      .toContain('"command":"hold without output"'), { timeout: 15_000 });
    expect(sessions.cancel("chat-1", held)).toBe(true);
    expect(await done(held)).toMatchObject({ stopReason: "cancelled" });
  }, 60_000);
});

describe("a host sign-in", () => {
  it.skipIf(process.platform === "win32")("signs in to the provider homes a session reads, shows no display, and the inventory then finds the login", async () => {
    const home = path.join(root, "home");
    const homes: Record<string, string> = {
      HOME: home, CODEX_HOME: path.join(root, "codex-home"), CLAUDE_CONFIG_DIR: path.join(root, "claude-config"),
      XDG_CONFIG_HOME: path.join(root, "xdg-config"), XDG_DATA_HOME: path.join(root, "xdg-data"),
      XDG_STATE_HOME: path.join(root, "xdg-state"), XDG_CACHE_HOME: path.join(root, "xdg-cache"),
    };
    expect(Object.keys(homes).sort()).toEqual([...PROVIDER_HOME_VARIABLES].sort());
    for (const [name, value] of Object.entries(homes)) {
      await mkdir(value, { recursive: true });
      vi.stubEnv(name, value);
    }
    // The host was started from a desktop session; a sign-in must not open a browser there.
    vi.stubEnv("DISPLAY", ":0");
    vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");

    // What a session launch gets.
    const { checkout, runtime } = await checkoutAndRuntime("opencode", "#!/bin/sh\nexit 0\n");
    let fake!: ReturnType<typeof fakeAdapter>;
    const published: HostAgentEvent[] = [];
    const sessions = new HostAgentSessions(events => {
      const gateway = hostAgentGateway({ profileRoot: path.join(root, "profile"), privateRoots: () => [path.join(root, "profile"), checkout], events }, hostSupervisorScript(), hostCursorFiles());
      const internals = gateway as unknown as { events: AgentGatewayEvents; adapters: Map<string, AgentAdapter> };
      fake = fakeAdapter(() => internals.events);
      internals.adapters.set("opencode", fake.adapter);
      return gateway;
    }, () => runtime, event => published.push(event));
    stops.push(() => sessions.stop());
    sessions.start({ chatId: "chat-1", turnId: randomUUID(), provider: "opencode", cwd: checkout, nativeWorkspaceId: "ws-1", prompt: "edit", authorize: () => true });
    await vi.waitFor(() => expect(fake.starts).toHaveLength(1));
    const session = fake.starts[0]!.env;
    for (const [name, value] of Object.entries(homes)) expect(session[name]).toBe(value);
    expect(hostProviderHomes()).toEqual(homes);

    // A Codex in the account's own folder: its login writes the credential file Codex keeps in CODEX_HOME.
    const bin = path.join(home, ".local", "bin");
    await mkdir(bin, { recursive: true });
    for (const dir of [home, path.join(home, ".local"), bin]) await chmod(dir, 0o755);
    await writeFile(path.join(bin, "codex"), [
      "#!/bin/sh",
      'case "$1 $2" in',
      '  "--version ") echo "codex-cli 0.175.0";;',
      '  "login status") test -n "$CODEX_HOME" && test -f "$CODEX_HOME/auth.json" && { echo "Logged in using ChatGPT"; exit 0; }; echo "Not logged in" >&2; exit 1;;',
      '  "login --device-auth") env > "$HOME/sign-in.env"; test -n "$CODEX_HOME" && printf \'{"synthetic":true}\' > "$CODEX_HOME/auth.json"; echo "Signed in.";;',
      "esac",
    ].join("\n") + "\n", { mode: 0o755 });
    const inventory = new HostAgentInventory({
      home, managed: () => undefined, packaged: {}, log: () => {},
      search: (name, dirs) => searchExecutable(name, dirs.filter(dir => dir.startsWith(home + "/"))),
      searchPath: async () => "/usr/bin:/bin", settings: async () => ({ version: 1, executables: {} }),
    });
    const codex = async () => (await inventory.list()).agents.find(row => row.provider === "codex")!;
    expect(await codex()).toMatchObject({ signIn: "signed-out", unavailable: ["signed-out"] });

    const signIns = new HostSignIns(inventory, { log: () => {} });
    stops.push(() => signIns.stop());
    expect(await signIns.open({ controllerId: "controller-1", grantEpoch: 1, workspaceId: "ws-1", bindingGeneration: 1 }, "codex",
      { cols: 80, rows: 24 }, () => true)).toEqual({ terminalId: expect.any(String) });
    await vi.waitFor(async () => expect(await codex()).toMatchObject({
      signIn: "signed-in", unavailable: [], lastSignIn: { outcome: "signed-in", at: expect.any(Number) },
    }), { timeout: 15_000 });

    const signedIn = Object.fromEntries((await readFile(path.join(home, "sign-in.env"), "utf8")).trim().split("\n")
      .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    for (const name of PROVIDER_HOME_VARIABLES) expect(signedIn[name]).toBe(session[name]);
    expect(signedIn).not.toHaveProperty("DISPLAY");
    expect(signedIn).not.toHaveProperty("WAYLAND_DISPLAY");
    expect(["/usr/bin/true", "/bin/true"]).toContain(signedIn.BROWSER);
    // It ran in its own folder, removed afterwards, not in the checkout or the home.
    expect(signedIn.PWD).not.toBe(checkout);
    expect(signedIn.PWD).not.toBe(home);
  }, 30_000);
});
