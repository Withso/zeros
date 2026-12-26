import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { RemoteAgentsListResultSchema, type RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { OPEN_CODE_MINIMUM_VERSION } from "@zeros/protocol/opencode-providers";
import {
  AGENT_INVENTORY_REFRESH_MS, AGENT_INVENTORY_TTL_MS, HOST_AGENT_MINIMUM_VERSIONS, HostAgentInventory, hostAgentInventory,
  parseAgentVersion, type HostAgentInventoryOptions,
} from "../agent-inventory";
import { HOST_OPERATION_PARAMS } from "../operation-params";
import { searchExecutable } from "../agent-cli";
import { agentReleases, installedCursorRipgrep } from "../agent-releases";
import { hostAgentRulesFile, hostAgentRulesVersion, readForbiddenAgents, setAgentAllowed } from "../agent-settings";
import { verifiedRuntime } from "../installed-files";
import { cursorPackages, installCursor } from "./cursor-packages";
import { platformRuntimeTarget } from "../../agents/adapters/codex/binary-resolver";
import { findAgent } from "../../agents/registry";

const posix = process.platform !== "win32";

/**
 * A folder with an explicit 0755 at each level it creates, whatever the
 * umask: many Linux accounts default to 002, which makes new folders group-writable.
 */
function folder(path: string) {
  const created = mkdirSync(path, { recursive: true });
  if (!created) return;
  for (let dir = path; dir.length >= created.length; dir = dirname(dir)) chmodSync(dir, 0o755);
}

/** A home folder with fake provider CLIs: each records its calls in `calls` and answers from its script. */
function harness(scripts: Partial<Record<string, string>>, options: Partial<HostAgentInventoryOptions> = {}) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "zeros-agent-inventory-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, ".local", "bin");
  folder(bin);
  const calls = join(home, "calls");
  writeFileSync(calls, "");
  const write = (name: string, body: string, dir = bin) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> '${calls}'\n${body}\n`, { mode: 0o755 });
    return file;
  };
  for (const [name, body] of Object.entries(scripts)) write(name, body!);
  const clock = { now: 1_800_000_000_000 };
  const log: string[] = [];
  const inventory = new HostAgentInventory({
    home, now: () => clock.now, log: line => log.push(line), managed: () => undefined,
    // The host's own search, kept inside this home: no CLI installed on the test machine is found.
    search: (name, dirs) => searchExecutable(name, dirs.filter(dir => dir.startsWith(home + "/"))),
    searchPath: async () => "", settings: async () => ({ version: 1, executables: {} }),
    ...options,
  });
  return { home, bin, inventory, clock, log, write, calls: () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) };
}

const claude = 'case "$1" in --version) echo "2.1.341 (Claude Code)";; auth) echo \'{"loggedIn":true,"email":"person@example.com"}\';; esac';
const codex = 'case "$1" in --version) echo "codex-cli 0.176.0-alpha.2";; login) echo "Not logged in" >&2; exit 1;; esac';

describe("host agent inventory", () => {
  it("keeps Local's minimum versions, but for the first Claude Code that says whether it is signed in and the Antigravity its limits were tried with", () => {
    expect(HOST_AGENT_MINIMUM_VERSIONS).toEqual({
      claude: "2.1.40", codex: findAgent("codex")!.minCliVersion,
      opencode: OPEN_CODE_MINIMUM_VERSION, antigravity: "1.5.23",
    });
  });

  // The made-up Codex is a shell script.
  it.runIf(posix)("lets Codex write nothing beside the owner's own when it only asks for its version", async () => {
    const { home, inventory } = harness({ codex: `case "$1" in --version) mkdir -p "\${CODEX_HOME:-$HOME/.codex}/tmp"; echo "codex-cli 0.176.0";; login) exit 1;; esac` });
    expect((await inventory.list()).agents.find(row => row.provider === "codex")?.runtime?.version).toBe("0.176.0");
    expect(existsSync(join(home, ".codex"))).toBe(false);
  });

  it("reads versions as the Local probe does, without nulling real ones", () => {
    expect(parseAgentVersion("2.1.341 (Claude Code)")).toBe("2.1.341");
    expect(parseAgentVersion("codex-cli 0.176.0-alpha.2\n")).toBe("0.176.0-alpha.2");
    expect(parseAgentVersion("2025.11.06-8fe8a63")).toBe("2025.11.06-8fe8a63");
    expect(parseAgentVersion("antigravity 1.5")).toBe("1.5");
    expect(parseAgentVersion("codex-cli 0.175.0\n")).toBe("0.175.0");
    // OpenCode prints a leading `v`, which once left only "4.4".
    expect(parseAgentVersion("opencode v2.4.4\n")).toBe("2.4.4");
    expect(parseAgentVersion("v2.4.4")).toBe("2.4.4");
    // The CLI's own version comes first; a runtime's after it is ignored.
    expect(parseAgentVersion("opencode v2.4.4 (bun 1.2.19, node 24.1.0)")).toBe("2.4.4");
    expect(parseAgentVersion("build x1.2")).toBeNull();
    expect(parseAgentVersion("no version here")).toBeNull();
    expect(parseAgentVersion("1.2.3-" + "a".repeat(80))).toBeNull();
  });

  it.runIf(posix)("reports each provider's runtime and sign-in, never a path, digest or account", async () => {
    vi.stubEnv("OPENAI_API_KEY", "ambient");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { inventory, home, calls } = harness({
      claude, codex: 'test -z "$OPENAI_API_KEY" && test "$PWD" != "$HOME" || exit 9\n' + codex,
      agy: 'echo "1.4.0"', "cursor-agent": 'echo "2025.11.06-8fe8a63"',
    });
    const list = await inventory.list();
    expect(RemoteAgentsListResultSchema.parse(list)).toEqual(list);
    expect(list.agents).toEqual([
      { provider: "claude", installed: { version: "2.1.341", supported: true }, runtime: { source: "installed", version: "2.1.341", supported: true },
        signIn: "signed-in", allowed: true, unavailable: [] },
      { provider: "codex", installed: { version: "0.176.0-alpha.2", supported: true },
        runtime: { source: "installed", version: "0.176.0-alpha.2", supported: true }, signIn: "signed-out", allowed: true, unavailable: ["signed-out"] },
      // Sessions use the Cursor SDK, which isn't installed; the CLI found is something else.
      { provider: "cursor", installed: { version: "2025.11.06-8fe8a63", supported: true }, runtime: null, signIn: "unavailable",
        allowed: true, unavailable: [agentReleases("cursor").length ? "not-installed" : "unsupported-platform"] },
      { provider: "opencode", installed: null, runtime: null, signIn: "unavailable", allowed: true, unavailable: ["not-installed"] },
      // Too old to start, so its sign-in is never probed.
      { provider: "antigravity", installed: { version: "1.4.0", supported: false }, runtime: { source: "installed", version: "1.4.0", supported: false },
        signIn: "unverified", allowed: true, unavailable: ["unsupported-version"] },
    ]);
    const text = JSON.stringify(list);
    for (const detail of [home, "person@example.com", "/bin/"]) expect(text).not.toContain(detail);
    expect(calls().sort()).toEqual(["agy --version", "claude --version", "claude auth status --json", "codex --version",
      "codex login status", "cursor-agent --version"]);
    expect(inventory.runtime("claude")).toMatchObject({ source: "installed", version: "2.1.341", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(inventory.runtime("codex")).toBeUndefined();
  });

  it.runIf(posix)("prefers a packaged runtime and still reports the installed CLI", async () => {
    const { inventory, write, home } = harness({ claude: 'echo "2.1.40"' });
    const packaged = mkdtempSync(join(home, "package-"));
    const runtime = write("claude", claude.replace("2.1.341", "2.1.400"), packaged);
    const withPackage = new HostAgentInventory({ ...inventoryOptions(inventory), packaged: { claude: runtime } });
    const row = (await withPackage.list()).agents[0];
    expect(row).toMatchObject({ installed: { version: "2.1.40", supported: true }, runtime: { source: "packaged", version: "2.1.400" }, unavailable: [] });
    expect(withPackage.runtime("claude")?.executable).toBe(runtime);
  });

  it.runIf(posix)("answers from cache, refreshes at most every 30 seconds and checks once at a time", async () => {
    const { inventory, clock, calls } = harness({ claude });
    const [first, second] = await Promise.all([inventory.list(), inventory.list({ refresh: true })]);
    expect(second).toBe(first);
    expect(calls()).toHaveLength(2);
    clock.now += AGENT_INVENTORY_REFRESH_MS - 1;
    expect(await inventory.list({ refresh: true })).toBe(first);
    clock.now += 1;
    expect((await inventory.list({ refresh: true })).checkedAt).toBe(clock.now);
    // Unchanged: the sign-in is checked again, the version is not.
    expect(calls()).toEqual(["claude --version", "claude auth status --json", "claude auth status --json"]);
    clock.now += AGENT_INVENTORY_TTL_MS - 1;
    await inventory.list();
    expect(calls()).toHaveLength(3);
    clock.now += 1;
    await inventory.list();
    expect(calls()).toHaveLength(4);
  });

  it.runIf(posix)("looks again soon at an agent it couldn't check", async () => {
    let answer: "unverified" | "signed-in" = "unverified";
    const { inventory, clock } = harness({ claude }, { signIn: async () => answer });
    const row = async () => (await inventory.list()).agents[0]!.unavailable;
    expect(await row()).toEqual(["unverified"]);
    answer = "signed-in";
    clock.now += AGENT_INVENTORY_REFRESH_MS - 1;
    expect(await row()).toEqual(["unverified"]);
    clock.now += 1;
    expect(await row()).toEqual([]);
    // What it could check counts as long as before.
    answer = "unverified";
    clock.now += AGENT_INVENTORY_TTL_MS - 1;
    expect(await row()).toEqual([]);
  });

  it.runIf(posix)("checks a shared installed and configured path once and keeps its repin notice", async () => {
    let chosen = "";
    const trust = vi.fn(async (_path: string) => true);
    const { inventory, clock, write, bin } = harness({ claude }, {
      settings: async () => ({ version: 1, executables: { claude: chosen } }),
      trusted: trust,
    });
    chosen = join(bin, "claude");
    await inventory.list();
    trust.mockClear();
    write("claude", claude.replace("2.1.341", "2.1.342") + " ");
    clock.now += AGENT_INVENTORY_REFRESH_MS;
    const row = (await inventory.list({ refresh: true })).agents[0];
    expect(row).toMatchObject({ runtime: { source: "override", version: "2.1.342" }, repinnedAt: clock.now });
    expect(trust.mock.calls.filter(args => args[0] === chosen)).toHaveLength(1);
  });

  it.runIf(posix)("pins a changed runtime again only while it is still private and reports a version", async () => {
    const { inventory, clock, log, write, bin } = harness({ claude });
    await inventory.list();
    const pinned = inventory.runtime("claude")!.sha256;
    const later = () => { clock.now += AGENT_INVENTORY_REFRESH_MS; return inventory.list({ refresh: true }); };

    write("claude", claude.replace("2.1.341", "2.1.342"));
    let row = (await later()).agents[0];
    expect(row).toMatchObject({ runtime: { version: "2.1.342" }, repinnedAt: clock.now, unavailable: [] });
    expect(inventory.runtime("claude")!.sha256).not.toBe(pinned);
    expect(log).toEqual(["Host agent claude: its installed runtime changed and was pinned again"]);

    // Writable by others: no longer found, yet reported as changed rather than missing, and the last pin is not used.
    chmodSync(join(bin, "claude"), 0o777);
    row = (await later()).agents[0];
    expect(row).toMatchObject({ runtime: { version: null, supported: false }, signIn: "unavailable", unavailable: ["changed"] });
    expect(inventory.runtime("claude")).toBeUndefined();
    await later();
    expect(log).toHaveLength(2);
    expect(log[1]).toBe("Host agent claude: its installed runtime changed and is not trusted");

    chmodSync(join(bin, "claude"), 0o755);
    expect((await later()).agents[0].unavailable).toEqual([]);

    // A change that no longer reports a version is not pinned.
    write("claude", "echo unknown");
    expect((await later()).agents[0].unavailable).toEqual(["changed"]);
  });

  it("only advertises configured runtimes for sessions both creation paths can start", async () => {
    const { inventory, home } = harness({}, {
      platform: "linux", packaged: { cursor: __filename, antigravity: __filename, claude: __filename },
      trusted: async () => true, version: async () => "99.1.2", signIn: async () => "configured",
    });
    const rows = (await inventory.list()).agents.filter(row => row.runtime);
    expect(rows.map(row => row.provider).sort()).toEqual(["antigravity", "claude", "cursor"]);
    for (const row of rows) {
      const agentId = row.provider;
      const chat = { chatId: "12345678-1234-4234-8234-123456789abc", agentId };
      expect(row).toMatchObject({ signIn: "configured", runtime: { supported: true } });
      const admitted = HOST_OPERATION_PARAMS["workspace.create"].safeParse({ agentId }).success;
      expect(HOST_OPERATION_PARAMS["chats.upsert"].safeParse({ chat }).success).toBe(admitted);
      expect(row.unavailable.length === 0, agentId).toBe(admitted);
      expect(!!inventory.runtime(agentId), agentId).toBe(admitted);
    }
    expect(inventory.signInTarget("cursor")?.homes.HOME).toBe(home);
  });

  it("applies the host owner's choices", async () => {
    const { inventory } = harness({}, {
      packaged: { cursor: __filename }, policy: () => ({ allowed: { codex: false } }),
      signIn: async () => "configured", platform: "win32",
      search: async name => ({ filename: name === "agy" ? __filename : null, untrusted: false }),
      trusted: async () => true, version: async () => "1.5.23",
    });
    const rows = Object.fromEntries((await inventory.list()).agents.map(row => [row.provider, row]));
    expect(rows.codex).toMatchObject({ allowed: false, unavailable: ["not-installed", "not-allowed"] });
    expect(rows.cursor).toMatchObject({ runtime: { source: "packaged", version: null, supported: true }, signIn: "unverified", allowed: true, unavailable: ["unsupported-platform"] });
    expect(rows.antigravity).toMatchObject({ runtime: { version: "1.5.23", supported: true }, unavailable: ["unsupported-platform"] });
    expect([inventory.runtime("cursor"), inventory.signInTarget("cursor")]).toEqual([undefined, undefined]);
  });

  it("says that Windows is what it can't run on, before anything somebody could change there", async () => {
    const { inventory } = harness({}, { platform: "win32", search: async () => ({ filename: null, untrusted: false }) });
    const rows = Object.fromEntries((await inventory.list()).agents.map(row => [row.provider, row.unavailable]));
    expect([rows.antigravity, rows.cursor, rows.claude]).toEqual([["unsupported-platform"], ["unsupported-platform"], ["not-installed"]]);
  });
});

describe.runIf(posix)("a packaged Cursor", () => {
  it("is signed in when the SDK's own store holds a login, can be signed in to while allowed, and is pinned again when it changes", async () => {
    const { inventory, home } = harness({});
    const entry = join(home, "package", "cursor.cjs");
    folder(dirname(entry));
    writeFileSync(entry, "first");
    const options = (inventory as unknown as { options: HostAgentInventoryOptions }).options;
    let allowed = true;
    Object.assign(options, { packaged: { cursor: entry }, policy: () => ({ allowed: { cursor: allowed } }) });
    const row = async () => (await inventory.list({ refresh: true })).agents.find(agent => agent.provider === "cursor")!;
    const later = async () => { (inventory as unknown as { cached: null }).cached = null; return row(); };
    expect(await row()).toMatchObject({ signIn: "not-configured", unavailable: ["signed-out"] });
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(inventory.signInTarget("cursor")).toMatchObject({ runtime: { executable: entry, sha256: sha("first"), version: null }, homes: { HOME: home } });

    folder(join(home, ".cursor", "sdk"));
    writeFileSync(join(home, ".cursor", "sdk", "auth.json"),
      JSON.stringify({ version: 1, backendUrl: "https://api2.cursor.sh", apiKey: "synthetic-test-only", createdAtMs: 1 }), { mode: 0o600 });
    writeFileSync(entry, "second");
    expect(await later()).toMatchObject({ signIn: "configured", unavailable: [] });
    expect(inventory.runtime("cursor")).toMatchObject({ executable: entry, sha256: sha("second") });
    expect(inventory.signInTarget("cursor")?.runtime).toMatchObject({ sha256: sha("second") });

    allowed = false;
    expect(await later()).toMatchObject({ allowed: false, unavailable: ["not-allowed"] });
    expect(inventory.signInTarget("cursor")).toBeUndefined();
    expect(inventory.runtime("cursor")).toBeUndefined();
  });
});

describe.runIf(cursorPackages())("Zeros' own copy of Cursor", () => {
  it("comes before a packaged one, is refused with one byte changed in any file, and is whole again once installed again", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "zeros-own-cursor-")));
    onTestFinished(() => { execFileSync("chmod", ["-R", "u+rwX", home]); rmSync(home, { recursive: true, force: true }); });
    const inventory = hostAgentInventory(() => [], { cursor: __filename }, home);
    const row = async () => { inventory.invalidate(); return (await inventory.list()).agents.find(agent => agent.provider === "cursor")!; };
    expect(await row()).toMatchObject({ runtime: { source: "packaged" } });
    await installCursor(home);
    const whole = { runtime: { source: "managed", version: agentReleases("cursor")[0]!.version, supported: true }, unavailable: ["signed-out"] };
    expect(await row()).toMatchObject(whole);
    const { runtime } = inventory.signInTarget("cursor")!;
    expect(() => verifiedRuntime(runtime)).not.toThrow();

    const file = join(runtime.files!.folder, "node_modules", "zod", "v3", "index.cjs"), text = readFileSync(file, "utf8");
    chmodSync(file, 0o644);
    writeFileSync(file, text.replace("e", "f"));
    expect(() => verifiedRuntime(runtime)).toThrow("Changed agent files");
    expect(await row()).toMatchObject({ runtime: { source: "managed", supported: false }, signIn: "unavailable", unavailable: ["changed"] });
    expect(inventory.signInTarget("cursor")).toBeUndefined();

    await installCursor(home);
    expect(await row()).toMatchObject(whole);
    const search = installedCursorRipgrep(runtime.executable);
    chmodSync(search, 0o444);
    expect(await row()).toMatchObject({ unavailable: ["changed"] });
    await installCursor(home);
    expect(await row()).toMatchObject(whole);
  }, 60_000);
});

describe.runIf(posix)("after a sign-in", () => {
  it("checks again, past a check that started before the login changed, and reports how the sign-in ended", async () => {
    let status: "signed-in" | "signed-out" = "signed-out";
    let asked = 0;
    let open!: () => void;
    let gate: Promise<void> | null = new Promise(resolve => { open = resolve; });
    const { inventory, home } = harness({ codex }, {
      signIn: async () => { const seen = status; asked++; await gate; return seen; },
      homes: () => ({ CODEX_HOME: "/elsewhere/codex", HOME: "/not-this-home" }),
    });
    const row = (list: RemoteAgentsList) => list.agents.find(agent => agent.provider === "codex")!;
    // A check is under way when the login changes.
    const before = inventory.list();
    await vi.waitFor(() => expect(asked).toBe(1));
    status = "signed-in";
    inventory.invalidate();
    const after = inventory.list();
    open();
    gate = null;
    expect(row(await before)).toMatchObject({ signIn: "signed-out", unavailable: ["signed-out"] });
    expect(row(await after)).toMatchObject({ signIn: "signed-in", unavailable: [] });

    // What a sign-in runs: the session's homes, with this home.
    expect(inventory.signInTarget("codex")).toMatchObject({ runtime: { provider: "codex" }, homes: { CODEX_HOME: "/elsewhere/codex", HOME: home } });
    expect(inventory.signInTarget("claude")).toBeUndefined();

    inventory.recordSignIn("codex", "signed-in");
    const listed = await inventory.list();
    expect(row(listed).lastSignIn).toEqual({ outcome: "signed-in", at: expect.any(Number) });
    expect(RemoteAgentsListResultSchema.safeParse(listed).success).toBe(true);
  });

  it("never launches with a stale login or offers its sign-in target after invalidation", async () => {
    let signedIn = true;
    let release!: () => void;
    let waiting = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { inventory } = harness({ claude }, {
      signIn: async () => {
        if (!signedIn) { waiting = true; await gate; return "signed-out"; }
        return "signed-in";
      },
    });
    await inventory.list();
    expect(inventory.runtime("claude")).toBeDefined();
    signedIn = false;
    inventory.invalidate();
    expect(inventory.runtime("claude")).toBeUndefined();
    expect(inventory.signInTarget("claude")).toBeUndefined();
    const refreshed = inventory.list();
    await vi.waitFor(() => expect(waiting).toBe(true));
    expect(inventory.runtime("claude")).toBeUndefined();
    release();
    await refreshed;
    expect(inventory.runtime("claude")).toBeUndefined();
    expect(inventory.signInTarget("claude")).toBeDefined();
  });

  it("never combines a new executable with the old login during refresh", async () => {
    let waiting = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { inventory, clock, write } = harness({ claude }, {
      signIn: async (_provider, _path, version) => {
        if (version === "2.1.342") { waiting = true; await gate; return "signed-out"; }
        return "signed-in";
      },
    });
    await inventory.list();
    write("claude", claude.replace("2.1.341", "2.1.342") + "  ");
    clock.now += AGENT_INVENTORY_REFRESH_MS;
    const refreshed = inventory.list({ refresh: true });
    await vi.waitFor(() => expect(waiting).toBe(true));
    const during = inventory.runtime("claude");
    release();
    await refreshed;
    expect(during?.version).not.toBe("2.1.342");
    expect(inventory.runtime("claude")).toBeUndefined();
  });

  it("withdraws an earlier launch and sign-in target after a failed refresh", async () => {
    let failed = false;
    const { inventory, clock } = harness({ claude }, {
      policy: () => { if (failed) throw new Error("temporary policy failure"); return {}; },
    });
    await inventory.list();
    expect(inventory.runtime("claude")).toBeDefined();
    failed = true;
    clock.now += AGENT_INVENTORY_REFRESH_MS;
    await expect(inventory.list({ refresh: true })).rejects.toThrow();
    expect(inventory.runtime("claude")).toBeUndefined();
    expect(inventory.signInTarget("claude")).toBeUndefined();
    failed = false;
    await inventory.list();
    expect(inventory.runtime("claude")).toBeDefined();
  });

  it("holds back an agent from the moment a command at this computer turns it off, however fresh its list is", async () => {
    let home = "";
    const { inventory, calls, home: at } = harness({ claude }, {
      policy: async () => ({ allowed: Object.fromEntries((await readForbiddenAgents(home)).map(provider => [provider, false])) }), policyVersion: () => hostAgentRulesVersion(home),
    });
    home = at;
    const allowed = async () => (await inventory.list()).agents.find(row => row.provider === "claude")!.allowed;
    expect(await allowed()).toBe(true);
    const checks = calls().length;
    expect(await allowed()).toBe(true);
    expect(calls()).toHaveLength(checks);
    await setAgentAllowed(home, "claude", false);
    expect([inventory.runtime("claude"), inventory.signInTarget("claude")]).toEqual([undefined, undefined]);
    expect(await allowed()).toBe(false);
    await setAgentAllowed(home, "claude", true);
    expect(await allowed()).toBe(true);
    rmSync(hostAgentRulesFile(home));
    expect(await allowed()).toBe(true);
    expect(inventory.runtime("claude")).toBeDefined();
  });

  it("waits for a fresh launch snapshot if another provider changes login during a check", async () => {
    let waiting = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { inventory } = harness({ claude }, {
      signIn: async () => { waiting = true; await gate; return "signed-in"; },
    });
    const ready = inventory.list({ forLaunch: true });
    await vi.waitFor(() => expect(waiting).toBe(true));
    inventory.invalidate();
    release();
    await ready;
    expect(inventory.runtime("claude")).toBeDefined();
  });

  it("does not use a different login directory with a previous check", async () => {
    let login = "/original";
    const { inventory } = harness({ codex }, {
      homes: () => ({ CODEX_HOME: login }), signIn: async () => "signed-in",
    });
    await inventory.list();
    login = "/replacement";
    expect(inventory.signInTarget("codex")).toBeUndefined();
    expect(inventory.runtime("codex")).toBeUndefined();
    await inventory.list();
    expect(inventory.signInTarget("codex")?.homes.CODEX_HOME).toBe(login);
  });

  it("rechecks a configured CLI replaced during the installed version probe", async () => {
    let changed = false;
    const { inventory, write, bin } = harness({ claude }, {
      settings: async () => ({ version: 1, executables: { claude: join(bin, "claude") } }),
      version: async () => {
        if (changed) return "2.1.342";
        changed = true;
        write("claude", claude.replace("2.1.341", "2.1.342") + " ");
        return "2.1.341";
      },
    });
    await inventory.list();
    expect(inventory.runtime("claude")?.version).toBe("2.1.342");
  });

  it("says what an agent lacks only while the last check counts", async () => {
    const { inventory, clock } = harness({ claude, codex });
    expect(inventory.lacking("codex")).toBeUndefined();
    await inventory.list();
    expect([inventory.lacking("codex")?.unavailable, inventory.lacking("claude")]).toEqual([["signed-out"], undefined]);
    clock.now += AGENT_INVENTORY_TTL_MS;
    expect(inventory.lacking("codex")).toBeUndefined();
  });

  it("can sign in to a provider that isn't signed in yet", async () => {
    const { inventory } = harness({ codex }, { signIn: async () => "signed-out" });
    await inventory.list();
    expect(inventory.runtime("codex")).toBeUndefined();
    expect(inventory.signInTarget("codex")).toMatchObject({ runtime: { provider: "codex", version: "0.176.0-alpha.2" } });
  });
});

function inventoryOptions(inventory: HostAgentInventory): HostAgentInventoryOptions {
  return (inventory as unknown as { options: HostAgentInventoryOptions }).options;
}

describe.runIf(posix)("where the host finds a provider CLI", () => {
  const row = async (inventory: HostAgentInventory, provider: string) =>
    (await inventory.list()).agents.find(agent => agent.provider === provider)!;

  it("reports a CLI others could change as untrusted-location, never as missing", async () => {
    const { inventory, bin } = harness({ claude });
    // Writable by others. Group write alone depends on whether the group is private (agent-cli.test.ts).
    chmodSync(join(bin, "claude"), 0o757);
    expect(await row(inventory, "claude")).toMatchObject({ installed: null, runtime: null, unavailable: ["untrusted-location"] });
    const folder = harness({ claude });
    chmodSync(folder.bin, 0o777);
    expect(await row(folder.inventory, "claude")).toMatchObject({ unavailable: ["untrusted-location"] });
  });

  it("searches the session PATH after the standard folders, and Claude's local install", async () => {
    const tools = harness({});
    const npm = join(tools.home, ".npm-global", "bin");
    folder(npm);
    tools.write("codex", codex, npm);
    const local = join(tools.home, ".claude", "local");
    folder(local);
    tools.write("claude", claude, local);
    const inventory = new HostAgentInventory({ ...inventoryOptions(tools.inventory), searchPath: async () => `${npm}:/usr/bin:/bin` });
    expect(await row(inventory, "codex")).toMatchObject({ runtime: { source: "installed", version: "0.176.0-alpha.2" }, unavailable: ["signed-out"] });
    expect(inventory.runtime("claude")?.executable).toBe(join(local, "claude"));
  });

  it("pins an env-node script with the interpreter the session PATH gives it", async () => {
    const tools = harness({});
    const nodeBin = join(tools.home, ".nvm", "bin");
    folder(nodeBin);
    // A stand-in node that answers for the script it is given.
    tools.write("node", 'shift; case "$1" in --version) echo "2.1.341 (Claude Code)";; auth) echo \'{"loggedIn":true}\';; esac', nodeBin);
    writeFileSync(join(tools.bin, "claude"), "#!/usr/bin/env node\nrequire('./cli.js')\n", { mode: 0o755 });
    const options = { ...inventoryOptions(tools.inventory), searchPath: async () => `${nodeBin}:/usr/bin:/bin` };
    const inventory = new HostAgentInventory(options);
    expect(await row(inventory, "claude")).toMatchObject({ runtime: { version: "2.1.341", supported: true }, signIn: "signed-in", unavailable: [] });
    expect(inventory.runtime("claude")).toMatchObject({
      executable: join(tools.bin, "claude"), interpreter: { executable: join(nodeBin, "node"), sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });

    // No node on the session PATH: its interpreter is not installed. A node others could change is refused.
    expect(await row(new HostAgentInventory({ ...options, searchPath: async () => "/nonexistent" }), "claude"))
      .toMatchObject({ unavailable: ["not-installed"] });
    chmodSync(join(nodeBin, "node"), 0o777);
    expect(await row(new HostAgentInventory(options), "claude")).toMatchObject({ unavailable: ["untrusted-location"] });
  });

  it.runIf(!!platformRuntimeTarget() && process.platform !== "win32")("runs the native binary an npm Codex wrapper would start", async () => {
    const tools = harness({});
    const target = platformRuntimeTarget()!;
    const modules = join(tools.home, ".npm-global", "lib", "node_modules");
    const wrapper = join(modules, "@openai", "codex");
    const vendor = join(modules, ...target.packageName.split("/"), "vendor", target.triple, "bin");
    folder(join(wrapper, "bin"));
    folder(vendor);
    writeFileSync(join(wrapper, "package.json"), '{"name":"@openai/codex"}');
    writeFileSync(join(modules, ...target.packageName.split("/"), "package.json"), `{"name":"${target.packageName}"}`);
    writeFileSync(join(wrapper, "bin", "codex.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
    const native = tools.write("codex", codex, vendor);
    const { symlinkSync } = await import("node:fs");
    symlinkSync(join(wrapper, "bin", "codex.js"), join(tools.bin, "codex"));
    expect(await row(tools.inventory, "codex")).toMatchObject({ runtime: { source: "installed", version: "0.176.0-alpha.2" } });
    expect(tools.inventory.runtime("codex")).toBeUndefined();
    expect(tools.calls()).toContain("codex --version");
    const pinned = new HostAgentInventory({ ...inventoryOptions(tools.inventory), signIn: async () => "signed-in" });
    await pinned.list();
    expect(pinned.runtime("codex")).toMatchObject({ executable: native });
    expect(pinned.runtime("codex")?.interpreter).toBeUndefined();
  });

  it("uses only the CLI the host owner chose, when it is trusted", async () => {
    const tools = harness({ claude });
    const chosenDir = mkdtempSync(join(tools.home, "chosen-"));
    const chosen = tools.write("claude", claude.replace("2.1.341", "2.1.500"), chosenDir);
    const settings = (path: string) => async () => ({ version: 1 as const, executables: { claude: path } });
    let inventory = new HostAgentInventory({ ...inventoryOptions(tools.inventory), settings: settings(chosen) });
    expect(await row(inventory, "claude")).toMatchObject({ runtime: { source: "override", version: "2.1.500" }, unavailable: [] });
    inventory = new HostAgentInventory({ ...inventoryOptions(tools.inventory), settings: settings(join(chosenDir, "missing")) });
    expect(await row(inventory, "claude")).toMatchObject({ runtime: { source: "override" }, unavailable: ["not-installed"] });
    chmodSync(chosen, 0o757);
    inventory = new HostAgentInventory({ ...inventoryOptions(tools.inventory), settings: settings(chosen) });
    expect(await row(inventory, "claude")).toMatchObject({ unavailable: ["untrusted-location"] });
    // Settings anyone else could have written start nothing.
    inventory = new HostAgentInventory({ ...inventoryOptions(tools.inventory), settings: async () => { throw new Error("not private"); } });
    expect((await inventory.list()).agents.every(agent => agent.unavailable[0] === "unverified")).toBe(true);
  });
});

