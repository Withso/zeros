import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node-pty";
import { expect, it } from "vitest";
import { fixtureSealing } from "./controller-fixtures";
import { internalController } from "../internal-controller";
import { holdLoopbackSshd, startLoopbackSshd } from "./loopback-sshd";
import { waitConfirmed } from "./journey";

it.runIf(process.env.ZEROS_TEST_INSTALLED_SSH === "1")("uses the standalone protected host, restricted SSH attachment and native controller", async () => {
  const release = await holdLoopbackSshd();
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
  const previous = process.env.SSH_AUTH_SOCK;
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
  let daemon: Awaited<ReturnType<typeof startLoopbackSshd>> | undefined;
  let controller: ReturnType<typeof internalController> | undefined;
  try {
    execFileSync(node, ["scripts/build-internal-host.mjs", pkg], { timeout: 60000 });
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
    const ssh = join(staging, "ssh");
    mkdirSync(ssh);
    const argv = [node, "--no-global-search-paths", script, "host", "attach", ...profileArgs];
    if (argv.some(word => [...word].some(c => c === '"' || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)))
      throw new Error("Unexpected test path");
    const forced = argv.map(word => "'" + word.replaceAll("'", "'\\''") + "'").join(" ");
    daemon = await startLoopbackSshd(ssh, profile, {
      keyLine: ({ marker, publicKey }) => `restrict,command="env ${marker} ${forced}" ${publicKey.algorithm} ${publicKey.key}`,
    });
    process.env.SSH_AUTH_SOCK = daemon.agentSocket;
    const sealing = fixtureSealing();
    const open = () => internalController(join(staging, "controller home"), "test", sealing, { port: 8765 });
    controller = open();
    let code = "";
    const pairing = controller.pair({
      controllerName: "Test", ssh: { user: daemon.user, host: "127.0.0.1", identityFile: daemon.identityFile, port: daemon.port },
      sshPin: daemon.hostKey, confirmCode: async value => { code = value.code; return true; },
    });
    await waitConfirmed(profile);
    const approve = terminal(["connect", code], [["Capabilities for web", "read edit create-workspace"], ["Type yes to approve", "yes"]]);
    expect(await approve.exit).toBe(0);
    const peer = await pairing;
    if (!peer.ok) throw new Error(peer.reason);
    const { hostId, controllerId } = peer.host;
    const connected = await controller.connect(hostId);
    if (!connected.ok) throw new Error(connected.reading.state);
    const result = await connected.session.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" });
    expect(result.ok).toBe(true);
    const { workspaceId } = result.result as { workspaceId: string };
    const dest = { kind: "workspace" as const, hostId, workspaceId };
    const text = "saved ✓";
    expect(await connected.session.operate("checkout.create", dest, { path: "example.txt", text })).toMatchObject({ ok: true });
    cli("host", "stop");
    expect(await host.exit).toBe(0);
    await connected.session.ended;
    controller.shutdown();
    controller = open();
    const resumed = await start();
    const next = await controller.connect(hostId);
    if (!next.ok) throw new Error(next.reading.state);
    expect(next.session.mode).toBe("resynced");
    expect(await next.session.read("checkout.read", dest, { path: "example.txt" })).toMatchObject({ result: { text } });
    cli("disconnect", controllerId);
    expect(await next.session.ended).toMatchObject({ state: "access-revoked" });
    expect(await controller.connect(hostId)).toMatchObject({ ok: false, reading: { state: "access-revoked" } });
    cli("host", "stop");
    expect(await resumed.exit).toBe(0);
  } finally {
    controller?.shutdown();
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = previous;
    for (const child of procs) child.kill();
    try { await daemon?.stop(); } finally {
      release();
      rmSync(staging, { recursive: true, force: true });
    }
  }
}, 100000);
