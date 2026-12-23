import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { hostAgentInventory } from "../agent-inventory";
import { agentReleases, INSTALLABLE_AGENTS } from "../agent-releases";
import { HostInstalls } from "../host-installs";

// ZEROS_TEST_AGENT_DOWNLOADS=1 fetches about 600 MB from the makers into a home made for this. It needs no account.
it.runIf(process.env.ZEROS_TEST_AGENT_DOWNLOADS === "1")("installs every agent from its maker on this system", async () => {
  const home = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), "zeros-downloads-")));
  onTestFinished(() => {
    if (process.platform !== "win32") execFileSync("chmod", ["-R", "u+rwX", home]);
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  const real = userInfo().homedir, theirs = () => [".codex", ".claude", ".opencode"].flatMap(name => existsSync(join(real, name)) ? [name, ...readdirSync(join(real, name))] : []);
  const before = theirs();
  for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, home);
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY", "CLAUDE_CONFIG_DIR", "XDG_DATA_HOME"]) vi.stubEnv(name, undefined);
  // On Windows Codex finds the real profile whatever USERPROFILE says.
  mkdirSync(join(home, ".codex"));
  vi.stubEnv("CODEX_HOME", join(home, ".codex"));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const inventory = hostAgentInventory(() => [], undefined, home), installs = new HostInstalls(inventory);
  onTestFinished(() => installs.stop());
  const row = async (provider: string) => (await inventory.list()).agents.find(agent => agent.provider === provider)!;
  const shown = async (provider: string) => installs.shown(await row(provider));

  const first = await row("codex");
  installs.start("codex", () => true);
  await vi.waitFor(async () => expect((await installs.shown(first)).installing?.percent ?? 0).toBeGreaterThan(0), { timeout: 60_000, interval: 5 });
  installs.cancel("codex");
  await vi.waitFor(() => expect(installs.activeForUpdate).toBe(false), { timeout: 20_000 });
  expect((await row("codex")).runtime?.source).not.toBe("managed");

  for (const provider of INSTALLABLE_AGENTS) {
    const began = Date.now(), [release] = agentReleases(provider);
    expect(installs.start(provider, () => true), provider).toBe(true);
    await vi.waitFor(async () => expect((await shown(provider)).lastInstall).toBeDefined(), { timeout: 10 * 60_000, interval: 250 });
    const { runtime, unavailable, signIn } = await row(provider);
    const found = { provider, outcome: (await shown(provider)).lastInstall!.outcome, source: runtime?.source, version: runtime?.version, unavailable, signIn };
    process.stderr.write(`[agent-downloads] ${process.platform}-${process.arch} ${JSON.stringify({ ...found, seconds: Math.round((Date.now() - began) / 1_000) })}\n`);
    expect(found).toMatchObject({ outcome: "installed", source: "managed", version: release!.version, unavailable: ["signed-out"] });
    expect(readdirSync(join(home, ".zeros-host", "agent-runtimes", provider, release!.version)).filter(name => name.startsWith("."))).toEqual([]);
  }
  expect(theirs()).toEqual(before);
  // Claude Code's own installer and updates would put a program there.
  expect([join(".local", "bin"), join(".local", "share", "claude")].filter(name => existsSync(join(home, name)))).toEqual([]);
}, 30 * 60_000);
