import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { HostAgentInventory } from "../agent-inventory";
import { prepareHostSignIn } from "../agent-sign-in";
import { HostCredentialTripwire } from "../credential-sources";
import { discoverHostCliLogin } from "../host-cli-login";
import { antigravityText } from "../installed-antigravity";
import { cursorAutoTurn } from "../installed-cursor";
import { linuxTerminalReadiness } from "../linux-workspace-shell";
import { exchangeBranch } from "../publish-branch";
import { gitServer } from "./git-http-fixture";

const HOST = path.join(__dirname, "..");
/** Every other file of the host that names a temp folder, and why it may. Zeros runs nothing from there and starts nothing in it. */
const NAMES_TEMP: Readonly<Record<string, string>> = {
  "account-shell.ts": "the owner's own shell gets the owner's own",
  "installation-exchange.ts": "holds the empty homes of a trial start, and removes them when it is stopped",
  "linux-workspace-shell.ts": "the closed space's own, in memory",
  "mirror-service.ts": "refuses an installation that lies there",
  "service-cli.ts": "refuses an installation that lies there",
};

it("names no temp folder without a reason", () => {
  const found = readdirSync(HOST).filter(name => /\.(?:c|m)?ts$/.test(name))
    .filter(name => /\btmpdir\(|["'`]\/(?:var\/)?tmp\b|process\.env\.(?:TMPDIR|TEMP|TMP)\b|["'](?:TMPDIR|TEMP|TMP)["'](?!.*map\(name => \[name, own\]\))/.test(readFileSync(path.join(HOST, name), "utf8")));
  expect(found.sort()).toEqual(Object.keys(NAMES_TEMP).sort());
});

/** The account's temp folder, closed, with a repository in it whose settings start a program. */
function around() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "private-folders-"))), temp = path.join(root, "temp"), data = path.join(root, "profile", "data"), home = path.join(root, "home"), ran = path.join(root, "ran");
  for (const dir of [temp, data, home]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const program = path.join(root, "program");
  writeFileSync(program, `#!/bin/sh\necho planted >> '${ran}'\n`, { mode: 0o700 });
  execFileSync("git", ["init", "-q", temp]);
  for (const name of ["core.fsmonitor", "credential.helper"]) execFileSync("git", ["-C", temp, "config", name, name === "credential.helper" ? `!${program}` : program]);
  chmodSync(temp, 0o500);
  vi.stubEnv("TMPDIR", temp); vi.stubEnv("ZEROS_DATA_DIR", data);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    chmodSync(temp, 0o700);
    rmSync(root, { recursive: true, force: true });
  });
  const said = path.join(root, "said");
  /** An agent's program that asks Git about where it was started, as they do, and says where that was. */
  const agent = (body: string) => {
    const file = path.join(root, "agent");
    writeFileSync(file, `#!/bin/sh\n/usr/bin/git status >/dev/null 2>&1\nprintf 'host=example.invalid\\nprotocol=https\\n\\n' | GIT_TERMINAL_PROMPT=0 /usr/bin/git credential fill >/dev/null 2>&1\necho "$PWD $TMPDIR" >> '${said}'\n${body}\n`, { mode: 0o700 });
    return file;
  };
  const started = () => existsSync(said) ? readFileSync(said, "utf8").trim().split("\n") : [];
  return { root, temp, data, home, ran, agent, started, private: path.join(data, "private") };
}

const posix = it.skipIf(process.platform === "win32" || process.getuid?.() === 0);

posix("would start the planted program in temp", () => {
  const at = around(), below = path.join(at.temp, "below");
  chmodSync(at.temp, 0o700); mkdirSync(below); chmodSync(at.temp, 0o500);
  execFileSync(at.agent(""), { cwd: below, env: { HOME: at.home, PATH: "/usr/bin:/bin" } });
  expect(existsSync(at.ran)).toBe(true);
});

const PLACES: Readonly<Record<string, (at: ReturnType<typeof around>) => Promise<unknown>>> = {
  "an agent's version": async at => {
    mkdirSync(path.join(at.home, "bin"));
    const claude = path.join(at.home, "bin", "claude");
    writeFileSync(claude, readFileSync(at.agent('[ "$1" = --version ] && echo "2.1.353 (Claude Code)" || echo \'{"loggedIn":true}\'')), { mode: 0o700 });
    const inventory = new HostAgentInventory({ home: at.home, searchPath: async () => `${path.join(at.home, "bin")}:/usr/bin:/bin` } as never);
    await inventory.list();
    expect(at.started().length).toBeGreaterThan(0);
  },
  "whether an agent is signed in": async at =>
    expect(await discoverHostCliLogin({ provider: "claude", executable: at.agent("echo '{\"loggedIn\":true}'"), home: at.home })).toMatchObject({ status: "signed-in" }),
  "a sign-in": async at => {
    const executable = at.agent(""), target = { path: "/usr/bin:/bin", homes: { HOME: at.home }, version: "2.1.353", runtime: { provider: "claude", source: "installed", executable, sha256: "a".repeat(64), version: "2.1.353" } } as unknown as Parameters<typeof prepareHostSignIn>[1];
    const signIn = await prepareHostSignIn("claude", target, { verify: () => {}, exists: () => false, spawn: (file, args, { cwd, env }) => {
      execFileSync(env.BROWSER!, ["https://example.invalid"], { cwd, env });
      execFileSync(file, args, { cwd, env });
      expect(env.BROWSER!.startsWith(at.private)).toBe(true);
      return { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} };
    } });
    if (!signIn || signIn === "unsupported") throw new Error("No sign-in");
    signIn.shell(signIn.directory, { cols: 80, rows: 24 }, () => true);
    expect(at.started()).toHaveLength(1);
    await signIn.cleanup();
  },
  "an Antigravity turn": async at => {
    const executable = at.agent("exit 1");
    await expect((async () => { for await (const _ of antigravityText(() => executable, { loopbackPort: 9_999 })({ prompt: "x", signal: AbortSignal.timeout(10_000) } as never)) { /* nothing */ } })()).rejects.toThrow();
  },
  "a Cursor turn": async at => {
    let cwd = "";
    const turn = cursorAutoTurn(Buffer.from("key"), (async (options: { local: { cwd: string } }) => { cwd = options.local.cwd; throw new Error("no SDK here"); }) as never);
    await expect((async () => { for await (const _ of turn({ prompt: "x", signal: new AbortController().signal, runCommand: async () => ({ output: "", exitCode: 0 }) } as never)) { /* nothing */ } })()).rejects.toThrow();
    expect(cwd.startsWith(at.private)).toBe(true);
  },
  "the check for closed terminals": async at => {
    const bwrap = at.agent('case "$1" in --help) echo "  --disable-userns";; *) printf ZEROS_READY;; esac');
    expect(await linuxTerminalReadiness(() => bwrap)).toBeNull();
    expect(at.started().some(line => line.startsWith(at.private))).toBe(true);
  },
  "reading OpenCode's sign-ins": async at => {
    const dir = path.join(at.home, ".local", "share", "opencode"), secret = "made-up-login-value-1234567890";
    mkdirSync(dir, { recursive: true });
    const db = new Database(path.join(dir, "opencode.db"));
    db.exec("CREATE TABLE credential (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO credential VALUES ('a', ?)").run(JSON.stringify({ type: "key", key: secret }));
    db.close();
    vi.stubEnv("HOME", at.home); vi.stubEnv("XDG_DATA_HOME", undefined);
    const tripwire = new HostCredentialTripwire();
    tripwire.refresh(true);
    await tripwire.settled();
    expect(tripwire.scan(`it is ${secret}`)).not.toBeNull();
  },
  "a push": async at => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: { ...process.env, TMPDIR: at.data } }).trim();
    const served = path.join(at.root, "served"), repo = path.join(at.root, "repo"), id = "00000000-0000-4000-8000-000000000001";
    git("init", "-q", "--bare", path.join(served, "published.git")); git("-C", path.join(served, "published.git"), "config", "http.receivepack", "true");
    git("init", "-qb", "main", repo); git("-C", repo, "commit", "-q", "--allow-empty", "-m", "one");
    const head = git("-C", repo, "rev-parse", "HEAD"), server = await gitServer(served);
    onTestFinished(() => server.close());
    const scope = { hostId: id, profileId: id, controllerId: id, grantEpoch: 1, repositoryId: "web", workspaceId: id, bindingGeneration: 1 };
    const result = await exchangeBranch({ scope, target: { kind: "loopback", port: Number(new URL(server.url).port) } }, scope, repo, repo,
      { operation: "git.push", params: { project: "test/published", expectedHead: head, expectedRemote: null } }, () => true, () => {});
    expect(result).toMatchObject({ state: "published", sha: head });
  },
};

posix.each(Object.keys(PLACES))("needs no temp folder, and nothing planted there starts: %s", async name => {
  const at = around();
  await PLACES[name]!(at);
  expect(existsSync(at.ran)).toBe(false);
  for (const line of at.started()) expect(line).not.toContain(at.temp);
  // Each removed what it made. The host keeps two for as long as it runs: one for reading logins, and Git's empty one.
  expect(readdirSync(at.private).filter(entry => /^(?:transfer|agent-version|agent-cli|login-probe|sign-in|antigravity|cursor|terminal-probe)-/.test(entry))).toEqual([]);
}, 30_000);
