import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node-pty";
import { expect, it } from "vitest";
import { fixtureSealing } from "./controller-fixtures";
import { internalController } from "../internal-controller";
import { RemoteHostsService, type RemoteHostsEvent } from "../service";
import { holdLoopbackSshd, startLoopbackSshd } from "./loopback-sshd";
import { waitConfirmed } from "./journey";

it.runIf(process.env.ZEROS_TEST_INSTALLED_SSH === "1")("pairs, edits, reconnects and revokes an installed SSH host through the app service", async () => {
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
  const caller = { contents: 7, document: 1, appWindow: true };
  let service: RemoteHostsService | undefined;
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
    const home = join(staging, "controller home");
    const identity = { account: "test", session: "one" };
    const events: RemoteHostsEvent[] = [];
    const open = () => {
      const controller = internalController(home, identity.account, sealing, { port: 8765 });
      const app = new RemoteHostsService({
        identity: () => identity,
        authorizer: { entitled: who => who.account === "test" },
        controller: account => account === "test" ? controller : null,
        emit: (_, event) => events.push(event),
      });
      expect(app.setEnabled(caller, true)).toEqual({ enabled: true });
      return { app, controller };
    };
    const first = open();
    service = first.app;
    const { pairingId } = service.startPairing(caller, {
      controllerName: "Test", ssh: { user: daemon.user, host: "127.0.0.1", identityFile: daemon.identityFile, port: daemon.port },
      sshPin: daemon.hostKey,
    });
    expect(pairingId).toBeTruthy();
    const pairCode = () => {
      const event = events.find(e => e.kind === "pairing" && e.pairingId === pairingId && e.progress.step === "confirm-code");
      return event?.kind === "pairing" && event.progress.step === "confirm-code" ? event.progress.code.code : undefined;
    };
    await expect.poll(pairCode, { timeout: 15000 }).toBeTruthy();
    expect(service.answerPairing(caller, pairingId!, true)).toEqual({ ok: true });
    await waitConfirmed(profile);
    const approve = terminal(["connect", pairCode()!], [["Capabilities for web", "read edit create-workspace"], ["Type yes to approve", "yes"]]);
    expect(await approve.exit).toBe(0);
    await expect.poll(() => first.app.hosts(caller).hosts, { timeout: 15000 }).toHaveLength(1);
    const { hostId, controllerId } = first.controller.paired()[0]!;
    expect(await service.connect(caller, hostId)).toMatchObject({ ok: true });
    const repository = { kind: "repository" as const, hostId, repositoryId: "web" };
    expect(await service.operate({ ...caller, document: 2 }, hostId, "workspace.create", repository, {}))
      .toMatchObject({ ok: false, reason: "not-authorized" });
    expect(await service.operate(caller, hostId, "workspace.create", { ...repository, hostId: randomUUID() }, {}))
      .toMatchObject({ ok: false, reason: "wrong-host" });
    const result = await service.operate(caller, hostId, "workspace.create", repository, {});
    expect(result.ok).toBe(true);
    const { workspaceId } = result.result as { workspaceId: string };
    const dest = { kind: "workspace" as const, hostId, workspaceId };
    const text = "saved ✓ " + randomUUID();
    const original = await service.read(caller, hostId, "checkout.read", dest, { path: "README.md" });
    expect(original).toMatchObject({ ok: true, result: { text: "original" } });
    const { digest } = original.result as { digest: string };
    expect(await service.operate(caller, hostId, "checkout.write", dest, { path: "README.md", text, expectedDigest: digest }))
      .toMatchObject({ ok: true });
    expect(await service.operate(caller, hostId, "checkout.create", dest, { path: "example.txt", text })).toMatchObject({ ok: true });
    expect(await service.read(caller, hostId, "git.diff", dest, {}))
      .toMatchObject({ ok: true, result: { patch: expect.stringContaining("+" + text) } });
    const worktrees = git("worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree "));
    expect(worktrees).toHaveLength(2);
    const edited = worktrees[1]!.slice("worktree ".length);
    expect(readFileSync(join(edited, "README.md"), "utf8")).toBe(text);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("original");
    expect(existsSync(join(home, "example.txt"))).toBe(false);

    service.contentsEnded(caller.contents);
    expect(await service.read(caller, hostId, "workspace.get", dest, {})).toMatchObject({ ok: false, reason: "feature-off" });
    events.length = 0;
    service = open().app;
    expect(await service.connect(caller, hostId)).toMatchObject({ ok: true });
    expect(await service.read(caller, hostId, "checkout.read", dest, { path: "example.txt" })).toMatchObject({ result: { text } });
    cli("host", "stop");
    expect(await host.exit).toBe(0);
    await expect.poll(() => service!.hosts(caller).hosts[0]?.connected).toBe(false);
    events.length = 0;
    const resumed = await start();
    expect(await service.connect(caller, hostId)).toMatchObject({ ok: true });
    expect(events).toContainEqual(expect.objectContaining({ kind: "sync", mode: "resynced", hostId }));
    expect(await service.read(caller, hostId, "checkout.read", dest, { path: "example.txt" })).toMatchObject({ result: { text } });
    cli("disconnect", controllerId);
    await expect.poll(() => service!.hosts(caller).hosts[0]?.state).toBe("access-revoked");
    expect(await service.connect(caller, hostId)).toMatchObject({ ok: false, reason: "access-revoked" });
    cli("host", "stop");
    expect(await resumed.exit).toBe(0);
  } finally {
    service?.contentsEnded(caller.contents);
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = previous;
    for (const child of procs) child.kill();
    try { await daemon?.stop(); } finally {
      release();
      rmSync(staging, { recursive: true, force: true });
    }
  }
}, 100000);
