import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { RemoteAgentsListResultSchema } from "@zeros/protocol/remote-agents";
import { OPEN_CODE_MINIMUM_VERSION } from "@zeros/protocol/opencode-providers";
import {
  AGENT_INVENTORY_REFRESH_MS, AGENT_INVENTORY_TTL_MS, HOST_AGENT_MINIMUM_VERSIONS, HostAgentInventory,
  parseAgentVersion, type HostAgentInventoryOptions,
} from "../agent-inventory";
import { trustedExecutable } from "../agent-cli";
import { findAgent } from "../../agents/registry";
import { antigravityRuntime } from "../../agents/adapters/antigravity/runtime";

const posix = process.platform !== "win32";

/** A home folder with fake provider CLIs: each records its calls in `calls` and answers from its script. */
function harness(scripts: Partial<Record<string, string>>, options: Partial<HostAgentInventoryOptions> = {}) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "zeros-agent-inventory-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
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
    // As the host's own search does: an untrusted CLI is not found.
    locate: async name => Object.hasOwn(scripts, name) && await trustedExecutable(join(bin, name), name) ? join(bin, name) : null,
    ...options,
  });
  return { home, bin, inventory, clock, log, write, calls: () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) };
}

const claude = 'case "$1" in --version) echo "2.1.341 (Claude Code)";; auth) echo \'{"loggedIn":true,"email":"person@example.com"}\';; esac';
const codex = 'case "$1" in --version) echo "codex-cli 0.176.0-alpha.2";; login) echo "Not logged in" >&2; exit 1;; esac';

describe("host agent inventory", () => {
  it("keeps Local's minimum versions", () => {
    expect(HOST_AGENT_MINIMUM_VERSIONS).toEqual({
      claude: findAgent("claude")!.minCliVersion, codex: findAgent("codex")!.minCliVersion,
      opencode: OPEN_CODE_MINIMUM_VERSION, antigravity: antigravityRuntime.minimumVersion,
    });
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
      // Sessions use the Cursor SDK; the CLI found only signs in.
      { provider: "cursor", installed: { version: "2025.11.06-8fe8a63", supported: true }, runtime: null, signIn: "unavailable",
        allowed: true, actsWithoutAsking: false, unavailable: ["not-installed", "needs-opt-in"] },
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
    const { inventory, write, home } = harness({ claude: 'echo "1.0.5"' });
    const packaged = mkdtempSync(join(home, "package-"));
    const runtime = write("claude", claude.replace("2.1.341", "2.1.400"), packaged);
    const withPackage = new HostAgentInventory({ ...inventoryOptions(inventory), packaged: { claude: runtime } });
    const row = (await withPackage.list()).agents[0];
    expect(row).toMatchObject({ installed: { version: "1.0.5", supported: true }, runtime: { source: "packaged", version: "2.1.400" }, unavailable: [] });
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

  it("applies the host owner's choices", async () => {
    const { inventory } = harness({}, {
      packaged: { cursor: __filename }, policy: () => ({ allowed: { codex: false }, cursorActsWithoutAsking: true }),
      signIn: async () => "configured", platform: "win32",
      locate: async name => name === "agy" ? __filename : null,
      trusted: async () => true, version: async () => "1.5.23",
    });
    const rows = Object.fromEntries((await inventory.list()).agents.map(row => [row.provider, row]));
    expect(rows.codex).toMatchObject({ allowed: false, unavailable: ["not-installed", "not-allowed"] });
    expect(rows.cursor).toMatchObject({ runtime: { source: "packaged", version: null, supported: true }, actsWithoutAsking: true, signIn: "configured", unavailable: [] });
    // Antigravity on Windows comes with its own sandboxing change.
    expect(rows.antigravity).toMatchObject({ runtime: { version: "1.5.23", supported: true }, unavailable: ["unsupported-platform"] });
    expect(inventory.runtime("cursor")).toBeUndefined();
  });
});

function inventoryOptions(inventory: HostAgentInventory): HostAgentInventoryOptions {
  return (inventory as unknown as { options: HostAgentInventoryOptions }).options;
}
