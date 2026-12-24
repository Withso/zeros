import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { closeGitCredentialBroker, hasAmbientGitHubCredential, prepareGitCredentialInvocation, prepareGitCredentialShellEnvironment, setGitCredentialSource } from "../../git/credential-broker";
import { runGit } from "../../git/git-exec";
import { macAdminRoot } from "../../host/direct-registration";
import { assertPrivateDirectory, createPrivateDirectory, createRunDirectory, socketPath } from "../private-directory";

// A made-up home needs a short path: Zeros' sockets lie in it.
const shortTemp = process.platform === "win32" ? tmpdir() : "/tmp";

let root: string;
const before = { ZEROS_DATA_DIR: process.env.ZEROS_DATA_DIR, HOME: process.env.HOME };
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(shortTemp, "programs-")));
  process.env.ZEROS_DATA_DIR = path.join(root, "Application Support", "com.zeros");
  process.env.HOME = path.join(root, "home");
  mkdirSync(process.env.HOME);
});
afterEach(async () => {
  setGitCredentialSource(null);
  await closeGitCredentialBroker();
  for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  rmSync(root, { recursive: true, force: true });
});

it("names no folder for hooks or templates, and Git works without one", async () => {
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  await runGit(repo, ["init", "-q", "-b", "main"]);
  expect(existsSync(path.join(repo, ".git", "hooks"))).toBe(false);
  await runGit(repo, ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first"]);
  const value = async (key: string) => (await runGit(repo, ["config", "--get", key])).stdout.trim();
  expect(await value("core.hooksPath")).toBe(process.platform === "win32" ? "NUL" : "/dev/null");
  expect(await value("init.templateDir")).toBe("");
});

// The helpers' socket is a file, and Windows has none.
it.skipIf(process.platform === "win32")("keeps the sign-in helpers in the short private folder, where Git still runs them", async () => {
  setGitCredentialSource({ supports: () => true, getCredential: async () => ({ username: "someone", password: "a-made-up-value" }) } as never);
  const invocation = await prepareGitCredentialInvocation({ contextId: "test", protocol: "https", host: "example.com", authority: "example.com" });
  const folder = path.dirname(invocation!.env.GIT_ASKPASS!), parent = path.join(process.env.HOME!, ".zeros-run");
  expect(path.dirname(folder)).toBe(parent);
  for (const directory of [parent, folder]) expect(statSync(directory).mode & 0o777).toBe(0o700);
  const filled = await new Promise<string>((resolve, reject) => {
    const child = spawn("git", [...invocation!.gitConfigArgs, "credential", "fill"], { cwd: root, env: { ...process.env, ...invocation!.env } });
    let out = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.on("error", reject).on("close", () => resolve(out));
    child.stdin.end("protocol=https\nhost=example.com\n\n");
  });
  expect(filled).toContain("username=someone");
  await closeGitCredentialBroker();
  expect(readdirSync(parent)).toEqual([]);
});

it.skipIf(process.platform === "win32")("hands terminals only paths without a space, which build scripts often can't take", async () => {
  setGitCredentialSource({ supports: () => true, getCredential: async () => null } as never);
  const theirs = ["/usr/bin", "/bin"].join(path.delimiter);
  const shell = await prepareGitCredentialShellEnvironment("test", theirs), env = shell!.env;
  const added = env.PATH!.split(path.delimiter).filter(entry => !theirs.split(path.delimiter).includes(entry));
  expect(added).toEqual([path.dirname(env.ZEROS_GIT_AUTH_HELPER!)]);
  for (const value of [...added, env.ZEROS_GIT_AUTH_HELPER, env.ZEROS_GIT_AUTH_ASKPASS, env.ZEROS_GIT_AUTH_SOCKET]) expect(value).not.toMatch(/\s/);
  // As a Makefile with SHELL := env PATH=$(PATH) /bin/sh has it.
  expect(execFileSync("/bin/sh", ["-c", "env PATH=$PATH sh -c 'command -v git'"], { env: { PATH: env.PATH }, encoding: "utf8" }).trim())
    .toBe(path.join(added[0]!, "git"));
});

// Its made-up helpers are shell functions, and Git's path comes from a shell.
it.skipIf(process.platform === "win32")("asks only the person's own settings for their sign-in", async () => {
  const home = process.env.HOME!, repo = path.dirname(process.env.ZEROS_DATA_DIR!), git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  // A repository around Zeros' folder, with a helper of its own.
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "credential.helper", "!f() { echo username=other; echo password=made-up; }; f"]);
  expect(await hasAmbientGitHubCredential({ gitBinary: git, home })).toBe(false);
  execFileSync("git", ["config", "--file", path.join(home, ".gitconfig"), "credential.helper", "!f() { echo username=own; echo password=made-up; }; f"]);
  expect(await hasAmbientGitHubCredential({ gitBinary: git, home })).toBe(true);
});

it.skipIf(process.platform === "win32")("keeps sockets in a short private folder in the home, also with a long user name", async () => {
  const bytes = (file: string) => Buffer.byteLength(file);
  // As long as /Users/<name> gets: the longest path that all three sockets still fit in.
  const short = realpathSync(mkdtempSync("/tmp/h-")), home = path.join(short, "n".repeat(40 - bytes(short)));
  try {
    mkdirSync(home);
    process.env.HOME = home;
    const own = createRunDirectory("zeros-git-auth-", "s");
    expect(path.dirname(own)).toBe(path.join(home, ".zeros-run"));
    expect(statSync(path.dirname(own)).mode & 0o777).toBe(0o700);
    expect(bytes(path.join(own, "s"))).toBeLessThanOrEqual(103);
    const admin = macAdminRoot("/Users/somebody/Library/Application Support/com.zeros/remote");
    expect(admin).toBe(macAdminRoot("/Users/somebody/Library/Application Support/com.zeros/remote"));
    expect(bytes(path.join(admin, "runtime", "admin", "admin.sock"))).toBeLessThanOrEqual(103);
    setGitCredentialSource({ supports: () => true, getCredential: async () => ({ username: "someone", password: "a-made-up-value" }) } as never);
    const invocation = await prepareGitCredentialInvocation({ contextId: "test", protocol: "https", host: "example.com", authority: "example.com" });
    expect(path.dirname(path.dirname(invocation!.env.ZEROS_GIT_AUTH_SOCKET!))).toBe(path.join(home, ".zeros-run"));
    await closeGitCredentialBroker();
    // Too long even so: it says so, and leaves nothing.
    process.env.HOME = path.join(home, "m".repeat(80));
    mkdirSync(process.env.HOME);
    expect(() => socketPath("x", "s")).toThrow("too long");
    expect(() => createRunDirectory("zeros-git-auth-", "s")).toThrow("too long");
    expect(readdirSync(path.join(process.env.HOME, ".zeros-run"))).toEqual([]);
  } finally {
    rmSync(short, { recursive: true, force: true });
  }
});

it("removes what an engine left behind, and nothing of one that runs", () => {
  const ended = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }));
  const own = createPrivateDirectory("zeros-git-auth-"), parent = path.dirname(own);
  const left = path.join(parent, `zeros-git-auth-${ended}-abcdef`);
  mkdirSync(left);
  const next = createPrivateDirectory("zeros-git-auth-");
  expect(readdirSync(parent).sort()).toEqual([own, next].map(directory => path.basename(directory)).sort());
});

it("makes a new folder also when it can't remove one that was left behind", () => {
  const ended = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }));
  const parent = path.dirname(createPrivateDirectory("zeros-test-")), left = path.join(parent, `zeros-test-${ended}-abcdef`), kept = path.join(left, "kept");
  mkdirSync(kept, { recursive: true });
  writeFileSync(path.join(kept, "file"), "");
  chmodSync(kept, 0o500);
  try {
    for (let call = 0; call < 2; call++) expect(existsSync(createPrivateDirectory("zeros-test-"))).toBe(true);
  } finally { if (existsSync(kept)) chmodSync(kept, 0o700); }
  // Whatever prevented it has ended.
  createPrivateDirectory("zeros-test-");
  expect(existsSync(left)).toBe(false);
});

it.skipIf(process.platform === "win32")("refuses a private folder that is a link, or that others may enter", async () => {
  const own = createPrivateDirectory("zeros-test-"), parent = path.dirname(own);
  expect(() => assertPrivateDirectory(own)).not.toThrow();
  expect(() => assertPrivateDirectory(root)).toThrow("isn't one of");
  chmodSync(own, 0o755);
  expect(() => assertPrivateDirectory(own)).toThrow("open to others");
  rmSync(own, { recursive: true });
  expect(() => assertPrivateDirectory(own)).toThrow("missing");
  chmodSync(parent, 0o777);
  expect(() => createPrivateDirectory("zeros-test-")).toThrow("open to others");
  rmSync(parent, { recursive: true });
  symlinkSync(root, parent);
  expect(() => createPrivateDirectory("zeros-test-")).toThrow("missing or open");
});
