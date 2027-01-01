import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runVersionCommand } from "../../agents/provider-binary-override";
import { closeGitCredentialBroker, hasAmbientGitHubCredential, prepareGitCredentialInvocation, setGitCredentialSource } from "../../git/credential-broker";
import { runGit } from "../../git/git-exec";
import { createCommitIndexSnapshot } from "../../git/ops";
import { snapshotWorkingTree } from "../../git/turns-git";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

/**
 * Everything that names a temp folder, and why. Zeros' own programs and working folders belong in its data folder: see
 * createPrivateDirectory (../private-directory.ts). A new place fails here until somebody decides.
 * src/engine/host has its own list.
 */
const PLACES: Record<string, [uses: number, reason: string]> = {
  "electron/boot-trace.cjs": [1, "A log of the first moments, before Zeros knows its data folder. Only written."],
  "electron/design-recorder-host.ts": [1, "Drawings, read back as drawings."],
  "electron/design-recorder.ts": [1, "Removes those drawings."],
  "electron/ipc/commands/open-apps.ts": [1, "One icon, converted by macOS and read back as a picture."],
  "electron/ipc/commands/thumbnail-source.ts": [1, "A copy of one picture, for a thumbnail."],
  "electron/log-store.ts": [1, "A log a person asked to look at."],
  "electron/main.ts": [1, "The window data of a second start that ends at once."],
  "electron/remote-hosts/internal-installer.ts": [1, "An empty, private home for a trial start. Nothing there is run."],
  "src/engine/agent-control/control-cli.ts": [3, "Pictures an agent asked for, written by its own command."],
  "src/engine/agents/adapters/codex/host-sandbox.ts": [1, "Names what an agent on a host may write."],
  "src/engine/agents/adapters/cursor-sdk/host/host-client.ts": [1, "Only where another user runs the agent."],
  "src/engine/agents/gateway.ts": [2, "Only where another user runs the agent; and a comment."],
  "src/engine/design/recording-batch.ts": [1, "Reads the recorder's drawings."],
  "src/engine/env/launcher-env.ts": [1, "A comment."],
  "src/engine/files/attachment-temporary-directory.ts": [2, "Attachments on their way to an agent, which has to read them."],
  "../../packages/drive-machine/src/directory.ts": [1, "Knows macOS' second name for the folder."],
  "src/engine/git/cleanup.ts": [5, "Folders on their way out, such as node_modules. Nothing there is run."],
  "src/engine/local-orchestration/dropbox.ts": [1, "Where agents leave requests for Zeros, so they have to write there."],
};

const TEMP = /\btmpdir\s*\(|\btmpdir:|process\.env\.(?:TMPDIR|TMP|TEMP)\b|getPath\(["']temp["']\)|["'`](?:\/private)?(?:\/var)?\/tmp(?![\w-])/;

function* sources(directory: string): Generator<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!["__tests__", "node_modules", "generated", "dist"].includes(entry.name) && file !== path.join(desktop, "src/engine/host")) yield* sources(file);
    } else if (/\.(?:c|m)?[jt]sx?$/.test(entry.name) && !/\.test\./.test(entry.name)) yield file;
  }
}

it("names a temp folder only where somebody decided so", () => {
  const found: Record<string, number> = {};
  for (const root of ["src/engine", "electron", "shared", "../../packages/drive-machine/src"]) for (const file of sources(path.join(desktop, root))) {
    const uses = readFileSync(file, "utf8").split("\n").filter(line => TEMP.test(line)).length;
    if (uses) found[path.relative(desktop, file).split(path.sep).join("/")] = uses;
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(PLACES).map(([file, [uses]]) => [file, uses])));
});

// Sockets have no exception: only Zeros puts one where they lie.
it("keeps no socket in a temp folder", () => {
  expect(Object.values(PLACES).filter(([, reason]) => /socket/i.test(reason))).toEqual([]);
  expect(readFileSync(path.join(desktop, "src/engine/host/direct-registration.ts"), "utf8")).not.toMatch(TEMP);
});

let root: string;
const saved = { TMPDIR: process.env.TMPDIR, ZEROS_DATA_DIR: process.env.ZEROS_DATA_DIR };
beforeEach(() => { root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-temp-folders-"))); });
afterEach(async () => {
  setGitCredentialSource(null);
  await closeGitCredentialBroker();
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  if (existsSync(path.join(root, "temp"))) chmodSync(path.join(root, "temp"), 0o700);
  rmSync(root, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("works without a usable temp folder, and with its own settings only", async () => {
  const temp = path.join(root, "temp"), marker = path.join(root, "marker"), repo = path.join(root, "repo"), home = path.join(root, "home");
  const program = path.join(root, "other"), provider = path.join(root, "provider");
  for (const directory of [temp, repo, home]) mkdirSync(directory);
  writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  writeFileSync(provider, "#!/bin/sh\ngit status >/dev/null 2>&1\ngit credential fill </dev/null >/dev/null 2>&1\npwd\n", { mode: 0o755 });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();
  git(temp, "init", "-q");
  git(temp, "config", "core.fsmonitor", program);
  git(temp, "config", "credential.helper", program);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "file"), "one\n");
  git(repo, "add", "file");
  git(repo, "commit", "-q", "-m", "first");
  // Those settings do apply there.
  git(temp, "status");
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  chmodSync(temp, 0o555);
  process.env.TMPDIR = temp;
  process.env.ZEROS_DATA_DIR = path.join(root, "data");
  expect(tmpdir()).toBe(temp);

  const binary = git(repo, "--exec-path") + "/git";
  expect(await hasAmbientGitHubCredential({ gitBinary: binary, home })).toBe(false);
  setGitCredentialSource({ supports: () => true, getCredential: async () => ({ username: "someone", password: "made-up" }) } as never);
  const request = { contextId: "test", protocol: "https" as const, host: "example.com", authority: "example.com" };
  expect(await prepareGitCredentialInvocation(request)).not.toBeNull();
  const version = await runVersionCommand(provider, [], { timeoutMs: 10_000 });
  expect(path.dirname(version.stdout.trim())).toBe(path.join(root, "data", "private"));
  writeFileSync(path.join(repo, "file"), "two\n");
  await runGit(repo, ["add", "file"]);
  const index = await createCommitIndexSnapshot(repo, git(repo, "rev-parse", "HEAD"));
  expect(path.dirname(index.directory)).toBe(path.join(root, "data", "private"));
  expect(await snapshotWorkingTree(repo, "refs/zeros/test", { largeFiles: [] })).toMatch(/^[0-9a-f]{40}$/);
  expect(existsSync(marker)).toBe(false);
});
