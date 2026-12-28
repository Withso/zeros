import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteAgentSignIn, RemoteAgentSignInOutcome, RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { openCodeRuntime } from "../../agents/adapters/opencode/runtime";
import { HOST_LOGIN_COMMANDS } from "../agent-cli";
import type { HostSignInTarget } from "../agent-inventory";
import {
  HOST_SIGN_IN_ARGS, HostSignIns, hostSignInEnvironment, noBrowserProgram, prepareHostSignIn, withoutEscapes, type SignInInventory, type SignInPty, type SignInSpawn,
} from "../agent-sign-in";
import type { HostLinkSignInProvider, HostSignInProvider } from "../operation-params";
import type { HostTerminalScope } from "../terminals";

const scope = (controllerId: string, workspaceId = "ws-1"): HostTerminalScope => ({ controllerId, grantEpoch: 1, workspaceId, bindingGeneration: 1 });
const ME = scope("controller-me");
const OTHER = scope("controller-other");
const SIZE = { cols: 80, rows: 24 };

type FakePty = SignInPty & { file: string; args: string[]; env: Record<string, string>; data(text: string): void; exit(code: number): void; written: string[]; killed: boolean };

/** A spawn whose terminals the test drives: what they print, and how they exit. */
function fakeSpawn() {
  const started: FakePty[] = [];
  const spawn: SignInSpawn = (file, args, options) => {
    let onData: (text: string) => void = () => {};
    let onExit: (code: number) => void = () => {};
    const pty: FakePty = {
      file, args, env: options.env, written: [], killed: false,
      write: data => { pty.written.push(data); }, resize: () => {},
      kill: () => { pty.killed = true; queueMicrotask(() => onExit(-1)); },
      onData: cb => { onData = cb; }, onExit: cb => { onExit = cb; },
      data: text => onData(text), exit: code => onExit(code),
    };
    started.push(pty);
    return pty;
  };
  return { spawn, started };
}

/** An inventory with one runtime per provider, reporting `signIn` after each sign-in. */
function fakeInventory(signIn: Partial<Record<HostSignInProvider, RemoteAgentSignIn>> = {}, version: Partial<Record<HostSignInProvider, string>> = {}) {
  const recorded: Array<{ provider: HostSignInProvider | HostLinkSignInProvider; outcome: RemoteAgentSignInOutcome }> = [];
  let checks = 0;
  const inventory: SignInInventory & { status: typeof signIn } = {
    status: signIn,
    list: async () => {
      checks++;
      return { checkedAt: 0, agents: (["claude", "codex", "opencode"] as const).map(provider => ({
        provider, installed: null, runtime: null, signIn: inventory.status[provider] ?? "signed-out", allowed: true, unavailable: [],
      })) } as RemoteAgentsList;
    },
    signInTarget: (provider): HostSignInTarget => ({
      runtime: { provider, source: "installed", executable: `/opt/${provider}`, sha256: "0".repeat(64),
        version: version[provider as HostSignInProvider] ?? (provider === "opencode" ? openCodeRuntime.version : "1.0.0") },
      path: "/usr/bin:/bin", homes: { HOME: "/home/person", CODEX_HOME: "/home/person/.codex-work" },
    }),
    invalidate: () => {},
    recordSignIn: (provider, outcome) => { recorded.push({ provider, outcome }); },
  };
  return { inventory, recorded, checks: () => checks };
}

function signIns(options: { platform?: NodeJS.Platform; signIn?: Partial<Record<HostSignInProvider, RemoteAgentSignIn>>; version?: Partial<Record<HostSignInProvider, string>> } = {}) {
  const { spawn, started } = fakeSpawn();
  const fake = fakeInventory(options.signIn, options.version);
  const log: string[] = [];
  const registry = new HostSignIns(fake.inventory, { spawn, verify: () => {}, platform: options.platform ?? "linux", log: line => log.push(line) });
  return { registry, started, log, ...fake };
}

afterEach(() => { vi.unstubAllEnvs(); });

describe("provider sign-in commands", () => {
  it("runs each provider's own login, needing no browser on the host", () => {
    expect(HOST_SIGN_IN_ARGS).toEqual({
      claude: ["auth", "login"],
      codex: ["login", "--device-auth"],
      opencode: ["auth", "login", "--standalone"],
    });
    // The same commands `zeros agents login` runs, except Codex's device code instead of a callback on the host.
    expect(HOST_SIGN_IN_ARGS.opencode).toEqual(HOST_LOGIN_COMMANDS.opencode.slice(1));
    expect(HOST_SIGN_IN_ARGS.claude).toEqual(HOST_LOGIN_COMMANDS.claude.slice(1));
  });

  it.skipIf(process.platform === "win32")("passes the session's provider homes and PATH, and no display, browser or provider key of the host", () => {
    const env = hostSignInEnvironment({ path: "/usr/local/bin:/usr/bin:/bin", homes: { HOME: "/home/person", CODEX_HOME: "/home/person/.codex-work" } },
      "/usr/bin/true", "/profile/data/private/sign-in-1-x");
    expect(env).toMatchObject({ HOME: "/home/person", CODEX_HOME: "/home/person/.codex-work", PATH: "/usr/local/bin:/usr/bin:/bin", TMPDIR: "/profile/data/private/sign-in-1-x" });
    for (const name of ["DISPLAY", "WAYLAND_DISPLAY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) expect(env).not.toHaveProperty(name);
    // A provider that would open a browser runs a program that does nothing instead.
    expect(env!.BROWSER).toBe("/usr/bin/true");
    expect(hostSignInEnvironment({ path: "", homes: {} }, "/usr/bin/true", "/x", "win32")).toBeNull();
    expect(hostSignInEnvironment({ path: "", homes: {} }, "true", "/x", "linux")).toBeNull();
  });

  it.runIf(process.platform === "linux")("raises the memory score before a terminal starts the provider login", async () => {
    const { inventory } = fakeInventory(), { spawn, started } = fakeSpawn();
    const target = inventory.signInTarget("codex")!;
    target.runtime.executable = "/bin/sh";
    const login = await prepareHostSignIn("codex", target, { spawn, verify: () => {} });
    if (!login || login === "unsupported") throw new Error("Missing login");
    try {
      login.shell(login.directory, SIZE, () => true);
      const { file, args } = started[0]!;
      expect(args.slice(-3)).toEqual(["/bin/sh", "login", "--device-auth"]);
      const output = execFileSync(file, [...args.slice(0, -2), "-c", "cat /proc/self/oom_score_adj"], { encoding: "utf8" });
      expect(Number(output)).toBe(Math.max(800, Number(readFileSync("/proc/self/oom_score_adj", "utf8"))));
    } finally { await login.cleanup(); }
  });

  it.skipIf(process.platform === "win32")("always sets BROWSER for a sign-in on macOS and Linux, to a program that does nothing", async () => {
    const { inventory } = fakeInventory();
    for (const platform of ["darwin", "linux"] as const) for (const provider of ["claude", "codex", "opencode"] as const) {
      const { spawn, started } = fakeSpawn();
      const signIn = await prepareHostSignIn(provider, inventory.signInTarget(provider)!, { spawn, platform, verify: () => {} });
      if (!signIn || signIn === "unsupported") throw new Error(`${platform} ${provider}: no sign-in`);
      signIn.shell(signIn.directory, SIZE, () => true);
      const browser = started[0]!.env.BROWSER!;
      expect(existsSync(browser), `${platform} ${provider}`).toBe(true);
      expect(() => execFileSync(browser, ["https://example.invalid/oauth"])).not.toThrow();
      await signIn.cleanup();
    }
  });

  it.skipIf(process.platform === "win32")("falls back to a private script that does nothing on a host without /usr/bin/true or /bin/true", async () => {
    const directory = mkdtempSync(join(tmpdir(), "no-browser-"));
    try {
      expect(await noBrowserProgram(directory, file => file === "/bin/true")).toBe("/bin/true");
      const script = await noBrowserProgram(directory, () => false);
      expect(script).toBe(join(directory, "no-browser"));
      expect(statSync(script).mode & 0o777).toBe(0o700);
      expect(execFileSync(script, ["https://example.invalid/oauth"]).toString()).toBe("");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    // A sign-in writes it inside its own folder, removed with it.
    const { inventory } = fakeInventory();
    const { spawn, started } = fakeSpawn();
    const signIn = await prepareHostSignIn("claude", inventory.signInTarget("claude")!, { spawn, platform: "linux", verify: () => {}, exists: () => false });
    if (!signIn || signIn === "unsupported") throw new Error("no sign-in");
    signIn.shell(signIn.directory, SIZE, () => true);
    expect(started[0]!.env.BROWSER).toBe(join(signIn.directory, "no-browser"));
    await signIn.cleanup();
    expect(existsSync(signIn.directory)).toBe(false);
  });

  it("reads output as text through terminal escapes, OSC 8 links ended by ST or BEL included", () => {
    const link = (url: string, end: string) => `\u001b]8;;${url}${end}${url}\u001b]8;;${end}`;
    expect(withoutEscapes(`visit: ${link("https://claude.ai/oauth", "\u001b\\")}\r\nPaste code here if prompted >`))
      .toBe("visit: https://claude.ai/oauth\r\nPaste code here if prompted >");
    expect(withoutEscapes(`visit: ${link("https://claude.ai/oauth", "\u0007")}`)).toBe("visit: https://claude.ai/oauth");
    expect(withoutEscapes("\u001b[31mdevice code\u001b[0m request failed\u001b(B")).toBe("device code request failed");
  });

  it("checks a managed Windows runtime's private storage before preparing its sign-in", async () => {
    const { inventory } = fakeInventory({});
    const found = inventory.signInTarget("opencode")!;
    const target = { ...found, runtime: { ...found.runtime, windowsStore: "C:\\Users\\ada\\.zeros-host" } };
    const refused = fakeSpawn();
    const storage = vi.fn(async () => { throw new Error("not private"); });
    expect(await prepareHostSignIn("opencode", target, { spawn: refused.spawn, platform: "linux", verify: () => {}, windowsStorage: storage })).toBeNull();
    expect(storage).toHaveBeenCalledWith("C:\\Users\\ada\\.zeros-host", found.runtime.executable);
    expect(refused.started).toHaveLength(0);
    const passed = fakeSpawn();
    const signIn = await prepareHostSignIn("opencode", target, { spawn: passed.spawn, platform: "linux", verify: () => {}, windowsStorage: async () => {} });
    expect(signIn).not.toBeNull();
    if (signIn && signIn !== "unsupported") await signIn.cleanup();
  });

  it("refuses an OpenCode other than the version whose login command the host knows", async () => {
    const { inventory } = fakeInventory({}, { opencode: "2.4.3" });
    const target = inventory.signInTarget("opencode")!;
    expect(await prepareHostSignIn("opencode", target, { spawn: fakeSpawn().spawn, platform: "linux" })).toBe("unsupported");
    const { registry, started } = signIns({ version: { opencode: "2.5.0" } });
    expect(await registry.open(ME, "opencode", SIZE, () => true)).toBe("unsupported");
    expect(started).toHaveLength(0);
    // The version it knows starts.
    const current = signIns();
    expect(await current.registry.open(ME, "opencode", SIZE, () => true)).toEqual({ terminalId: expect.any(String) });
    expect(current.started[0]!.args.slice(-4)).toEqual(["/opt/opencode", "auth", "login", "--standalone"]);
  });
});

describe("host sign-ins", () => {
  it("binds the terminal to the controller that opened it, and allows one sign-in per provider", async () => {
    const { registry, started } = signIns();
    const opened = await registry.open(ME, "codex", SIZE, () => true);
    expect(opened).toEqual({ terminalId: expect.any(String) });
    const { terminalId } = opened as { terminalId: string };
    expect(started).toHaveLength(1);
    expect(started[0]!.args.slice(-3)).toEqual(["/opt/codex", "login", "--device-auth"]);

    // The same controller gets its own terminal again; another is told the provider is busy.
    expect(await registry.open(ME, "codex", SIZE, () => true)).toEqual({ terminalId });
    expect(await registry.open(OTHER, "codex", SIZE, () => true)).toBe("busy");
    // The same controller from another workspace can't reach this terminal either.
    expect(await registry.open(scope("controller-me", "ws-2"), "codex", SIZE, () => true)).toBe("busy");
    expect(started).toHaveLength(1);
    // Another provider signs in alongside.
    expect(await registry.open(OTHER, "claude", SIZE, () => true)).toEqual({ terminalId: expect.any(String) });

    started[0]!.data("Enter this code: ABCD-1234\r\n");
    expect(registry.list(ME, { terminalId })).toMatchObject({ output: "Enter this code: ABCD-1234\r\n" });
    for (const attempt of [
      () => registry.list(OTHER, { terminalId }),
      () => registry.control(OTHER, { operation: "PTY_WRITE", params: { terminalId, data: "x" } }),
      () => registry.control(OTHER, { operation: "PTY_RESIZE", params: { terminalId, cols: 100, rows: 30 } }),
      () => registry.control(OTHER, { operation: "PTY_KILL", params: { terminalId } }),
    ]) expect(attempt).toThrow("terminal-unavailable");
    expect(started[0]!.written).toEqual([]);
    expect(started[0]!.killed).toBe(false);

    // Reading again from the start replays the output to the same controller.
    expect(registry.list(ME, { terminalId, after: 0 })).toMatchObject({ output: "Enter this code: ABCD-1234\r\n" });
    registry.control(ME, { operation: "PTY_WRITE", params: { terminalId, data: "y" } });
    expect(started[0]!.written).toEqual(["y"]);
    await registry.stop();
  });

  it("drops the output when the login exits and lets the next sign-in start", async () => {
    const { registry, started, recorded } = signIns({ signIn: { codex: "signed-in" } });
    const { terminalId } = await registry.open(ME, "codex", SIZE, () => true) as { terminalId: string };
    started[0]!.data("code\r\n");
    started[0]!.exit(0);
    expect(() => registry.list(ME, { terminalId })).toThrow("terminal-unavailable");
    await vi.waitFor(() => expect(recorded).toEqual([{ provider: "codex", outcome: "signed-in" }]));
    expect(await registry.open(OTHER, "codex", SIZE, () => true)).toEqual({ terminalId: expect.any(String) });
    await registry.stop();
  });

  it("opens a new terminal for the same controller while the one it closed is still ending", async () => {
    const { registry, started, recorded } = signIns();
    const { terminalId } = await registry.open(ME, "codex", SIZE, () => true) as { terminalId: string };
    let leave!: () => void;
    started[0]!.kill = () => { leave = () => started[0]!.exit(-1); };
    registry.control(ME, { operation: "PTY_KILL", params: { terminalId } });
    expect(registry.runningFor(ME, "codex")).toBeNull();
    const next = registry.open(ME, "codex", SIZE, () => true);
    expect(await registry.open(OTHER, "codex", SIZE, () => true)).toBe("busy");
    expect(started).toHaveLength(1);
    leave();
    expect(await next).toEqual({ terminalId: expect.not.stringMatching(terminalId) });
    expect([started.length, recorded.length]).toEqual([2, 1]);
    await registry.stop();
  });

  it("tells when a sign-in terminal has ended: when its login exits, or once the host stops even if the login lingers", async () => {
    const { registry, started } = signIns();
    expect(registry.ended("unknown")).toBeNull();
    const first = await registry.open(ME, "codex", SIZE, () => true) as { terminalId: string };
    const exited = vi.fn();
    void registry.ended(first.terminalId)!.then(exited);
    await Promise.resolve();
    expect(exited).not.toHaveBeenCalled();
    started[0]!.exit(0);
    await vi.waitFor(() => expect(exited).toHaveBeenCalled());
    // Still known once over, so a late write to it is redacted as well.
    expect(registry.ended(first.terminalId)).not.toBeNull();

    const second = await registry.open(ME, "claude", SIZE, () => true) as { terminalId: string };
    started[1]!.kill = () => {};
    await expect(registry.stop()).rejects.toThrow();
    await registry.ended(second.terminalId);
  }, 15_000);

  it("ends a sign-in when its controller's access ends", async () => {
    const { registry, started } = signIns();
    let allowed = true;
    const { terminalId } = await registry.open(ME, "claude", SIZE, () => allowed) as { terminalId: string };
    allowed = false;
    expect(() => registry.list(ME, { terminalId })).toThrow("terminal-unavailable");
    expect(started[0]!.killed).toBe(true);
    await registry.stop();
  });

  it("reports the outcome from the inventory's check after the login, not from its exit code", async () => {
    const cases: Array<{ provider: HostSignInProvider; platform: NodeJS.Platform; after: RemoteAgentSignIn; exit: number; output?: string; outcome: RemoteAgentSignInOutcome }> = [
      { provider: "claude", platform: "linux", after: "signed-out", exit: 0, outcome: "signed-out" },
      { provider: "claude", platform: "linux", after: "signed-in", exit: 1, outcome: "signed-in" },
      // Claude Code on macOS that exits cleanly without saving a login met a locked login Keychain.
      { provider: "claude", platform: "darwin", after: "signed-out", exit: 0, outcome: "keychain-locked" },
      { provider: "claude", platform: "darwin", after: "signed-out", exit: 1, outcome: "signed-out" },
      { provider: "claude", platform: "darwin", after: "signed-in", exit: 0, outcome: "signed-in" },
      { provider: "codex", platform: "linux", after: "signed-out", exit: 1, output: "Error logging in: device code request failed with status 403 Forbidden\r\n", outcome: "device-code-unavailable" },
      { provider: "codex", platform: "linux", after: "signed-out", exit: 1, output: "Error logging in: error sending request for url\r\n", outcome: "signed-out" },
      { provider: "codex", platform: "linux", after: "signed-out", exit: 1, output: "\u001b[31mError logging in:\u001b[0m device code \u001b[1mrequest failed\u001b[0m with status 403\r\n", outcome: "device-code-unavailable" },
      { provider: "opencode", platform: "linux", after: "configured", exit: 1, outcome: "signed-in" },
      { provider: "opencode", platform: "linux", after: "not-configured", exit: 0, outcome: "signed-out" },
    ];
    for (const entry of cases) {
      const { registry, started, recorded, checks } = signIns({ platform: entry.platform, signIn: { [entry.provider]: entry.after } });
      await registry.open(ME, entry.provider, SIZE, () => true);
      const before = checks();
      if (entry.output) started[0]!.data(entry.output);
      started[0]!.exit(entry.exit);
      await vi.waitFor(() => expect(recorded).toEqual([{ provider: entry.provider, outcome: entry.outcome }]));
      expect(checks()).toBe(before + 1);
    }
  });

  it("logs only the provider, the controller and the outcome", async () => {
    const { registry, started, log, recorded } = signIns({ signIn: { opencode: "configured" } });
    const { terminalId } = await registry.open(ME, "opencode", SIZE, () => true) as { terminalId: string };
    started[0]!.data("Enter your API key: sk-not-a-real-key\r\n");
    registry.control(ME, { operation: "PTY_WRITE", params: { terminalId, data: "sk-not-a-real-key\r" } });
    started[0]!.exit(0);
    await vi.waitFor(() => expect(recorded).toHaveLength(1));
    expect(log).toEqual([
      "Host sign-in started: opencode, controller controller-me",
      "Host sign-in ended: opencode, controller controller-me, signed-in",
    ]);
  });

  it("records no outcome for a login that never started", async () => {
    const fake = fakeInventory();
    const log: string[] = [];
    const registry = new HostSignIns(fake.inventory, {
      spawn: () => { throw new Error("spawn failed"); }, verify: () => {}, platform: "linux", log: line => log.push(line),
    });
    expect(await registry.open(ME, "claude", SIZE, () => true)).toBeNull();
    await vi.waitFor(() => expect(log.at(-1)).toBe("Host sign-in ended: claude, controller controller-me, not started"));
    expect(fake.recorded).toEqual([]);
    // The provider is free again.
    expect(await registry.open(ME, "claude", SIZE, () => true)).toBeNull();
  });

  it("ends every sign-in when the host stops, without checking the logins again", async () => {
    const { registry, started, recorded, log, checks } = signIns();
    await registry.open(ME, "claude", SIZE, () => true);
    const before = checks();
    await registry.stop();
    expect(started[0]!.killed).toBe(true);
    await vi.waitFor(() => expect(log.at(-1)).toBe("Host sign-in ended: claude, controller controller-me, host stopped"));
    expect(recorded).toEqual([]);
    expect(checks()).toBe(before);
    expect(await registry.open(ME, "codex", SIZE, () => true)).toBeNull();
  });

  it("checks the pinned runtime again before it starts", async () => {
    const fake = fakeInventory();
    const { spawn, started } = fakeSpawn();
    const registry = new HostSignIns(fake.inventory, {
      spawn, verify: () => { throw new Error("changed"); }, platform: "linux", log: () => {},
    });
    expect(await registry.open(ME, "codex", SIZE, () => true)).toBeNull();
    expect(started).toEqual([]);
  });
});
