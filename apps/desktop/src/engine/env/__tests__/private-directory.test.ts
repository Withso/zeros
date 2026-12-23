import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { closeGitCredentialBroker, hasAmbientGitHubCredential, prepareGitCredentialInvocation, setGitCredentialSource } from "../../git/credential-broker";
import { runGit } from "../../git/git-exec";
import { assertPrivateDirectory, createPrivateDirectory } from "../private-directory";

let root: string, previous: string | undefined;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-programs-")));
  previous = process.env.ZEROS_DATA_DIR;
  process.env.ZEROS_DATA_DIR = path.join(root, "Application Support", "com.zeros");
});
afterEach(async () => {
  setGitCredentialSource(null);
  await closeGitCredentialBroker();
  if (previous === undefined) delete process.env.ZEROS_DATA_DIR; else process.env.ZEROS_DATA_DIR = previous;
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

it("keeps the sign-in helpers in Zeros' data folder, where Git still runs them", async () => {
  setGitCredentialSource({ supports: () => true, getCredential: async () => ({ username: "someone", password: "a-made-up-value" }) } as never);
  const invocation = await prepareGitCredentialInvocation({ contextId: "test", protocol: "https", host: "example.com", authority: "example.com" });
  const folder = path.dirname(invocation!.env.GIT_ASKPASS!), parent = path.join(process.env.ZEROS_DATA_DIR!, "private");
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

it("asks only the person's own settings for their sign-in", async () => {
  const home = path.join(root, "home"), repo = path.dirname(process.env.ZEROS_DATA_DIR!), git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  mkdirSync(home);
  // A repository around Zeros' folder, with a helper of its own.
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "credential.helper", "!f() { echo username=other; echo password=made-up; }; f"]);
  expect(await hasAmbientGitHubCredential({ gitBinary: git, home })).toBe(false);
  execFileSync("git", ["config", "--file", path.join(home, ".gitconfig"), "credential.helper", "!f() { echo username=own; echo password=made-up; }; f"]);
  expect(await hasAmbientGitHubCredential({ gitBinary: git, home })).toBe(true);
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
