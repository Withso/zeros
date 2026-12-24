import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { resetLoginShellPathForTests } from "../../agents/adapters/shared/login-shell-path";
import { closeState, setStateRootForTesting } from "../../git/state";
import type { HostAgentEvent } from "../adapter";
import { hostSessionGateway } from "../agent-gateway";
import { HostAgentSessions, type HostSessionProvider } from "../agent-sessions";

const VERSIONS: Record<string, string> = { claude: "2.1.341", codex: "0.179.0", opencode: "2.4.4", antigravity: "1.5.23" };

/** On the real gateway and adapters, so that each provider's own words for an exit are the ones read. */
it.skipIf(process.platform === "win32").each([["claude", "Claude"], ["codex", "Codex"], ["opencode", "OpenCode"], ["antigravity", "Antigravity"]] as const)("says how %s ended, and nothing it printed", async (provider: HostSessionProvider, name) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-agent-exit-")));
  onTestFinished(async () => {
    closeState();
    setStateRootForTesting(null);
    resetLoginShellPathForTests();
    vi.unstubAllEnvs();
    // OpenCode's adapter keeps its settings in folders rm can't empty.
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) if (entry.isDirectory()) await chmod(path.join(entry.parentPath, entry.name), 0o700);
    await rm(root, { recursive: true, force: true });
  });
  const shell = path.join(root, "shell");
  await writeFile(shell, "#!/bin/sh\necho /usr/bin:/bin\n", { mode: 0o755 });
  for (const [variable, value] of Object.entries({ SHELL: shell, HOME: root, ZEROS_USER_SETTINGS_DIR: path.join(root, "settings"), ZEROS_DATA_DIR: path.join(root, "data") })) vi.stubEnv(variable, value);
  setStateRootForTesting(path.join(root, "state"));
  const checkout = path.join(root, "checkout"), profile = path.join(root, "profile"), executable = path.join(root, provider);
  await Promise.all([mkdir(checkout), mkdir(profile)]);
  await writeFile(executable, `#!/bin/sh\ncase "$*" in *--version*) echo ${VERSIONS[provider]}; exit 0;; esac\necho "printed beside the answer" >&2\nexit 5\n`, { mode: 0o755 });
  const runtime = { provider, source: "installed" as const, executable, version: VERSIONS[provider], sha256: createHash("sha256").update(await readFile(executable)).digest("hex") };
  const said: HostAgentEvent[] = [], log: string[] = [];
  const sessions = new HostAgentSessions(events => hostSessionGateway({ profileRoot: profile, privateRoots: () => [profile, checkout], events }),
    () => runtime, event => said.push(event), undefined, undefined, undefined, undefined, line => log.push(line));
  onTestFinished(() => sessions.stop());
  const turnId = randomUUID();
  expect(sessions.start({ chatId: "chat-1", turnId, provider, cwd: checkout, nativeWorkspaceId: "ws-1", prompt: "hello", authorize: () => true })).toBe(true);
  await vi.waitFor(() => expect(said.at(-1)).toMatchObject({ kind: "done", stopReason: "failed" }), { timeout: 30_000 });
  expect(said.flatMap(event => event.kind === "text" ? [event.text] : [])).toEqual([`${name} stopped before it answered (code 5).`]);
  expect(JSON.stringify([said, log])).not.toContain("printed beside");
}, 60_000);
