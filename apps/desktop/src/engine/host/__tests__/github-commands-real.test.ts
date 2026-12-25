// The real Claude Code, Codex and OpenCode, each told by a scripted model to use `git` and `gh` on their person's own
// computer, with GitHub through Zeros. Run on macOS and Linux with `ZEROS_TEST_AGENT_LOGINS=1`, as agent-git-login-real.test.ts.
// Claude's sandbox needs bubblewrap and socat on Linux, and in a container also ZEROS_TEST_CLAUDE_NESTED=1 (host-claude-sandbox.test.ts).
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { resetLoginShellPathForTests } from "../../agents/adapters/shared/login-shell-path";
import type { HostSessionProvider } from "../agent-sessions";
import { HostGithubCommands } from "../github-commands";
import { GIT, loginHome, readIfThere } from "./git-login-fixture";
import { agent, model } from "./scripted-agents";

const enabled = process.env.ZEROS_TEST_AGENT_LOGINS === "1" && process.platform !== "win32";
const nested = process.env.ZEROS_TEST_CLAUDE_NESTED === "1";
vi.mock("../../agents/adapters/claude-sdk/host-sandbox", async original => {
  const actual = await original<typeof import("../../agents/adapters/claude-sdk/host-sandbox")>();
  return { ...actual, claudeHostSandboxStatus: async (...args: Parameters<typeof actual.claudeHostSandboxStatus>) => process.env.ZEROS_TEST_CLAUDE_NESTED === "1" ? { available: true } : actual.claudeHostSandboxStatus(...args) };
});
const TOKEN = "ghu_from_zeros";
/** A Mac's own `git` first looks up the real one, and says so where a sandbox doesn't let it keep what it found. */
const LOOKUP = /^git: error: couldn't create cache file '[^']*\/xcrun_db-\w+' \(errno=Operation not permitted\)$/;

/** What the agent's one command says: which `gh` it finds, what that gets, and the login that Git gets. `outside`: it asks to run without a sandbox. */
async function use(provider: HostSessionProvider, outside: boolean) {
  const at = await loginHome(), { home, checkout, root } = at, tools = join(root, "tools"), said = join(checkout, "said.txt");
  for (const folder of [tools, join(home, ".claude")]) mkdirSync(folder);
  if (nested) writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ sandbox: { enableWeakerNestedSandbox: true } }));
  // GitHub's own program, in the place where the person has it.
  writeFileSync(join(tools, "gh"), '#!/bin/sh\necho "gh=$GH_TOKEN $*"\n');
  chmodSync(join(tools, "gh"), 0o755);
  const path = `${tools}:${process.env.PATH}`;
  for (const name of [".bash_profile", ".zprofile"]) writeFileSync(join(home, name), `export PATH=${path}\n`);
  vi.stubEnv("PATH", path);
  resetLoginShellPathForTests();
  vi.stubEnv("HOME", home);
  at.git("remote", "add", "origin", "git@github.com:me/web.git");
  const commands = await HostGithubCommands.start({ projects: () => ["me/web"], checkouts: () => [{ project: "me/web", gitDir: join(checkout, ".git") }], away: () => [], access: async () => ({ state: "token", token: TOKEN, expiresAt: Date.now() + 500_000 }), onChange: () => undefined });
  onTestFinished(() => commands.stop());
  const line = `{ command -v gh; gh pr list; printf 'url=https://github.com/me/web.git\\n\\n' | GIT_TERMINAL_PROMPT=0 ${GIT} credential fill; } > ${said} 2>&1`;
  const { sessions, events } = await agent(provider, at, await model(line, [], undefined, outside), undefined, undefined, commands);
  sessions.start(events.turn("Look at the pull requests."));
  await events.done();
  return { gh: join(commands.bin, "gh"), said: readIfThere(said).trim().split("\n").filter(line => !LOOKUP.test(line)) };
}

describe.runIf(enabled)("a real agent with GitHub through Zeros", () => {
  const both = (gh: string) => [gh, `gh=${TOKEN} pr list`, "protocol=https", "host=github.com", "path=me/web.git", "username=x-access-token", `password=${TOKEN}`];

  it.each(["opencode", "codex", "claude"] as const)("%s finds Zeros' gh first, and both get the access", async provider => {
    const { gh, said } = await use(provider, true);
    expect(said).toEqual(both(gh));
  }, 120_000);

  it("Codex gets it inside its sandbox too, for a command that the person let run", async () => {
    const { gh, said } = await use("codex", false);
    expect(said).toEqual(both(gh));
  }, 120_000);

  it("Claude hears where the command works, as its sandbox lets no command reach Zeros", async () => {
    const { gh, said } = await use("claude", false), sentence = "zeros: Zeros can't be reached from inside this sandbox. Run the command outside it.";
    expect(said.slice(0, 3)).toEqual([gh, sentence, sentence]);
    expect(said.join()).not.toContain(TOKEN);
  }, 120_000);
});
