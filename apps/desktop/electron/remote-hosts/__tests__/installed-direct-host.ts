import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { spawn } from "node-pty";
import { expect } from "vitest";

export const offlineOpenCode = {
  OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
  NO_PROXY: "127.0.0.1",
};

export async function installedDirectHost({ localModel = false, terminals = false }: { localModel?: boolean; terminals?: boolean } = {}) {
  const staging = mkdtempSync(join(realpathSync("/tmp"), "zi-"));
  const folder = join(staging, "it's a folder");
  mkdirSync(folder);
  const profile = join(folder, "p");
  const pkg = join(folder, "pkg");
  const script = join(pkg, "zeros.cjs");
  const profileArgs = ["--profile", profile];
  const env = { ...(localModel ? offlineOpenCode : {}), PATH: process.env.PATH!, HOME: folder };
  const options = { cwd: folder, env, timeout: 30000, encoding: "utf8" as const };
  const node = process.execPath;
  const phrase = randomBytes(32).toString("hex");
  const cli = (...args: string[]) => execFileSync(node, ["--no-global-search-paths", script, ...args, ...profileArgs], options);
  const procs = new Set<ReturnType<typeof spawn>>();
  function terminal(args: string[], answers: [string, string][], launcher = script, flags: string[] = []) {
    const child = spawn(node, ["--no-global-search-paths", launcher, ...args, ...profileArgs, ...flags], { cwd: folder, env, cols: 200 });
    procs.add(child);
    let log = "";
    child.onData(chunk => {
      log += chunk;
      if (answers.length && log.includes(answers[0]![0])) child.write(answers.shift()![1] + "\r");
    });
    const exited = new Promise<{ exitCode: number; signal?: number }>(resolve => child.onExit(event => {
      procs.delete(child);
      resolve(event);
    }));
    return {
      pid: child.pid,
      exit: exited.then(event => event.exitCode),
      ready: () => log.includes("Zeros host is running"),
      busy: () => log.includes("in use by another host process"),
      async crash() {
        if (!procs.has(child)) throw new Error("Fixture process already exited");
        child.kill("SIGKILL");
        expect((await exited).signal).toBe(constants.signals.SIGKILL);
      },
    };
  }
  function cleanup() {
    for (const child of procs) child.kill();
    if (!existsSync(staging)) return;
    // Managed agents are installed read-only.
    execFileSync("chmod", ["-R", "u+w", staging]);
    rmSync(staging, { recursive: true, force: true });
  }
  try {
    const release = join(folder, "release");
    const input = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" });
    execFileSync(node, ["scripts/build-internal-release.mjs", "1", release], { input, env, timeout: 60000 });
    const install = (dir: string) => execFileSync(node, [
      "--no-global-search-paths", join(release, "manager.cjs"), "install", dir, release,
    ], options);
    install(pkg);
    // A second installation reaches the profile lock even while the first launcher holds run.lock.
    const competingStart = () => {
      const other = join(folder, "other");
      install(other);
      return terminal(["host", "start"], [["Host unlock phrase", phrase]], join(other, "zeros.cjs"));
    };
    const repo = join(folder, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { ...options, cwd: repo });
    git("init", "-b", "main");
    writeFileSync(join(repo, "README.md"), "original");
    git("add", "README.md");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "test");
    expect(await terminal(["host", "init"], [["New host unlock", phrase], ["Confirm host unlock", phrase], ["Store the unlock key", "n"]]).exit).toBe(0);
    const start = async () => {
      const host = terminal(["host", "start"], [["Host unlock phrase", phrase]], script, terminals ? ["--terminal"] : []);
      await expect.poll(host.ready, { timeout: 15000 }).toBe(true);
      return host;
    };
    const host = await start();
    cli("host", "repositories", "approve", "web", repo);
    return { staging, folder, profile, node, script, profileArgs, cli, terminal, git, repo, host, start, competingStart, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
