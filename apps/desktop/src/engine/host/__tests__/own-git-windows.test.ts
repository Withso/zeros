import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { closeZerosDb } from "../../db";
import { setHostGitEnvironment } from "../../git/host-git-environment";
import { baseStart, fetchBase } from "../base-branch";
import { ownSignIn } from "../own-git";
import { gitServer } from "./git-http-fixture";

const LOGIN = { user: "ada", password: "their secret" };
const slashes = (path: string) => path.replaceAll("\\", "/");
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "credential.helper=", ...args], { encoding: "utf8" }).trim();

/** Says of each window that comes up which program it belongs to. */
const WATCH = `$seen = @{}; $first = $true
while (-not (Test-Path "$env:WATCH.stop")) {
  Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and -not $seen.ContainsKey($_.Id) } | ForEach-Object {
    $seen[$_.Id] = $true; if (-not $first) { Add-Content "$env:WATCH.seen" $_.ProcessName } }
  if ($first) { $first = $false; Set-Content "$env:WATCH.ready" "" }
  Start-Sleep -Milliseconds 50
}`;

/** Only on a runner: it opens a window, and keeps a sign-in for this server in Windows for as long as a test runs. */
describe.runIf(process.platform === "win32" && process.env.GITHUB_ACTIONS === "true")("a person's own Git sign-in on Windows", () => {
  /** Cloned some time ago, and `main` moved since, on a server that wants a sign-in. */
  async function cloned() {
    const at = realpathSync.native(mkdtempSync(join(tmpdir(), "own-git-"))), home = join(at, "home"), profile = join(at, "profile"), root = join(at, "repo"), work = join(at, "work");
    onTestFinished(() => { closeZerosDb(); rmSync(at, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
    for (const folder of [home, profile, work]) mkdirSync(folder);
    // Without HOME, as Windows starts the service. Git finds the person's settings through their folder.
    for (const [name, value] of [["ZEROS_DATA_DIR", join(at, "data")], ["HOME", undefined], ["HOMEDRIVE", undefined], ["HOMEPATH", undefined], ["USERPROFILE", home], ["GIT_CONFIG_GLOBAL", undefined]] as const) vi.stubEnv(name, value);
    setHostGitEnvironment({ home: profile, xdgConfigHome: profile, globalConfig: join(profile, "gitconfig") });
    onTestFinished(() => { vi.unstubAllEnvs(); setHostGitEnvironment(null); });
    git("init", "-q", "-b", "main", work);
    const commit = (name: string) => { git("-C", work, "commit", "-q", "--allow-empty", "-m", name); return git("-C", work, "rev-parse", "HEAD"); };
    const old = commit("one"), published = join(at, "served", "published.git");
    git("clone", "-q", "--bare", work, published);
    git("clone", "-q", published, root);
    const today = commit("two");
    git("-C", work, "push", "-q", published, "main");
    const server = await gitServer(join(at, "served"), { login: LOGIN });
    onTestFinished(() => server.close());
    const url = server.url + "/published.git";
    git("-C", root, "remote", "set-url", "origin", url);
    const settings = (text: string) => writeFileSync(join(home, ".gitconfig"), text);
    // Its own words for a server without encryption, which this one is.
    const unsafe = "[credential]\n\tallowUnsafeRemotes = true\n";
    settings(unsafe);
    const starts = async () => git("-C", root, "rev-parse", await baseStart(root, "main") + "^{commit}");
    const fetch = () => fetchBase(root, "main", "own", () => true, Date.now() + 30_000);
    return { at, root, url, old, today, server, settings, unsafe, starts, fetch };
  }

  /** Not waited for in place: Git asks this server who it is, and it runs in this process. */
  const keep = async (does: "approve" | "reject", url: string) => {
    const { protocol, host } = new URL(url), asked = spawn("git", ["credential", does], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    let said = "";
    asked.stderr.on("data", (part: Buffer) => { said += part; });
    const ended = new Promise(resolve => asked.once("close", resolve));
    asked.stdin.end(`protocol=${protocol.slice(0, -1)}\nhost=${host}\nusername=${LOGIN.user}\npassword=${LOGIN.password}\n\n`);
    expect([await ended, said]).toEqual([0, ""]);
  };

  /** Every window that comes up from now on. */
  async function windows(at: string) {
    const file = join(at, "windows"), watch = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", WATCH], { env: { ...process.env, WATCH: file }, stdio: "ignore", windowsHide: true });
    const ended = new Promise(resolve => watch.once("close", resolve));
    const stop = async () => { writeFileSync(file + ".stop", ""); await ended; };
    onTestFinished(stop);
    await vi.waitFor(() => expect(existsSync(file + ".ready")).toBe(true));
    return { stop, seen: () => existsSync(file + ".seen") ? readFileSync(file + ".seen", "utf8").trim().split(/\r?\n/) : [] };
  }

  it("begins from today's branch with the sign-in that Windows keeps", async () => {
    const f = await cloned();
    expect(await f.starts()).toBe(f.old);
    onTestFinished(() => keep("reject", f.url));
    await keep("approve", f.url);
    await f.fetch();
    expect(await f.starts()).toBe(f.today);
  });

  it.each([
    ["its credential manager", "", [], { GCM_INTERACTIVE: "auto" }],
    ["the program that a portable Git comes with", "\thelper =\n\thelper = helper-selector\n", ["-c", "credential.helper=", "-c", "credential.helper=helper-selector"], {}],
  ])("opens no window where there is no sign-in, which the same Git does when it may ask, through %s", async (_, helper, may, asked) => {
    const f = await cloned();
    f.settings(f.unsafe + helper);
    const { bin, env } = await ownSignIn(f.root, f.url), look = await windows(f.at);
    await expect(f.fetch()).rejects.toMatchObject({ step: "connect" });
    expect(look.seen()).toEqual([]);
    const asks = spawn(bin, [...may, "ls-remote", "--", f.url], { env: { SystemRoot: process.env.SystemRoot, ...env, ...asked }, stdio: "ignore", windowsHide: true });
    const over = new Promise(resolve => asks.once("close", resolve));
    try { await vi.waitFor(() => expect(look.seen()).not.toEqual([])); }
    finally { spawnSync("taskkill", ["/PID", String(asks.pid), "/T", "/F"]); await over; }
    expect(await f.starts()).toBe(f.old);
  });

  it("starts no program for SSH, also where the person's settings lead there", async () => {
    const f = await cloned(), ran = join(f.at, "ran"), program = join(f.at, "ssh.sh");
    writeFileSync(program, `#!/bin/sh\necho ran >> '${slashes(ran)}'\nexit 1\n`);
    const ssh = `[core]\n\tsshCommand = "sh '${slashes(program)}'"\n`;
    for (const [address, settings] of [["ssh://git@127.0.0.1/published.git", ssh], [f.url, `${ssh}[url "ssh://git@127.0.0.1/"]\n\tinsteadOf = ${f.server.url}/\n`]] as const) {
      f.settings(f.unsafe + settings);
      git("-C", f.root, "remote", "set-url", "origin", address);
      await expect(f.fetch()).rejects.toMatchObject({ reason: "git-stopped", step: "connect" });
      expect(existsSync(ran), address).toBe(false);
      const { bin, env } = await ownSignIn(f.root, address);
      spawnSync(bin, ["ls-remote", "--", address], { env: { SystemRoot: process.env.SystemRoot, ...env, GIT_ALLOW_PROTOCOL: "ssh" }, windowsHide: true });
      expect(existsSync(ran), address).toBe(true);
      rmSync(ran);
    }
  });
});
