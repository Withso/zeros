import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node-pty";
import { expect } from "vitest";

export async function installedDirectHost() {
  const staging = mkdtempSync(join(realpathSync("/tmp"), "zi-"));
  const folder = join(staging, "it's a folder");
  mkdirSync(folder);
  const profile = join(folder, "p");
  const pkg = join(folder, "pkg");
  const script = join(pkg, "zeros.cjs");
  const profileArgs = ["--profile", profile];
  const env = { PATH: process.env.PATH!, HOME: folder };
  const options = { cwd: folder, env, timeout: 30000, encoding: "utf8" as const };
  const node = process.execPath;
  const phrase = randomBytes(32).toString("hex");
  const cli = (...args: string[]) => execFileSync(node, ["--no-global-search-paths", script, ...args, ...profileArgs], options);
  const procs = new Set<ReturnType<typeof spawn>>();
  function terminal(args: string[], answers: [string, string][]) {
    const child = spawn(node, ["--no-global-search-paths", script, ...args, ...profileArgs], { cwd: folder, env, cols: 200 });
    procs.add(child);
    let log = "";
    child.onData(chunk => {
      log += chunk;
      if (answers.length && log.includes(answers[0]![0])) child.write(answers.shift()![1] + "\r");
    });
    const exit = new Promise<number>(resolve => child.onExit(event => {
      procs.delete(child);
      resolve(event.exitCode);
    }));
    return { exit, ready: () => log.includes("Zeros host is running") };
  }
  function cleanup() {
    for (const child of procs) child.kill();
    rmSync(staging, { recursive: true, force: true });
  }
  try {
    const release = join(folder, "release");
    const input = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" });
    execFileSync(node, ["scripts/build-internal-release.mjs", "1", release], { input, env, timeout: 60000 });
    execFileSync(node, ["--no-global-search-paths", join(release, "manager.cjs"), "install", pkg, release], options);
    const repo = join(folder, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { ...options, cwd: repo });
    git("init", "-b", "main");
    writeFileSync(join(repo, "README.md"), "original");
    git("add", "README.md");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "test");
    expect(await terminal(["host", "init"], [["New host unlock", phrase], ["Confirm host unlock", phrase], ["Store the unlock key", "n"]]).exit).toBe(0);
    const start = async () => {
      const host = terminal(["host", "start"], [["Host unlock phrase", phrase]]);
      await expect.poll(host.ready, { timeout: 15000 }).toBe(true);
      return host;
    };
    const host = await start();
    cli("host", "repositories", "approve", "web", repo);
    return { staging, folder, profile, node, script, profileArgs, cli, terminal, git, repo, host, start, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
