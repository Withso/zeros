import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { installOpenCode } from "./installed-opencode";
import { installedDirectHost } from "./installed-direct-host";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixtureSealing } from "./controller-fixtures";
import { internalController } from "../internal-controller";
import { RemoteHostsService, type RemoteHostsEvent } from "../service";
import { holdLoopbackSshd, startLoopbackSshd } from "./loopback-sshd";
import { waitConfirmed } from "./journey";

const binary = process.env.ZEROS_TEST_INSTALLED_OPENCODE;
const journey = binary ? "runs pinned OpenCode over SSH across approval, reconnect, restart and revocation"
  : "pairs, edits, reconnects and revokes an installed SSH host through the app service";
// A disposable HOME does not isolate the macOS login Keychain.
it.runIf(process.env.ZEROS_TEST_INSTALLED_SSH === "1" && (!binary || process.platform === "linux"))(journey, async () => {
  const release = await holdLoopbackSshd();
  const previous = process.env.SSH_AUTH_SOCK;
  let fixture: Awaited<ReturnType<typeof installedDirectHost>> | undefined;
  let daemon: Awaited<ReturnType<typeof startLoopbackSshd>> | undefined;
  const caller = { contents: 7, document: 1, appWindow: true };
  let service: RemoteHostsService | undefined;
  let observer: RemoteHostsService | undefined;
  let provider: Awaited<ReturnType<typeof installOpenCode>> | undefined;
  try {
    fixture = await installedDirectHost({ localModel: !!binary });
    if (binary) provider = await installOpenCode(fixture, binary);
    const { staging, profile, node, script, profileArgs, cli, terminal, git, repo, host, start } = fixture;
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
    const open = (folder = home) => {
      const controller = internalController(folder, identity.account, sealing, { port: 8765 });
      const app = new RemoteHostsService({
        identity: () => identity,
        authorizer: { entitled: who => who.account === "test" },
        controller: account => account === "test" ? controller : null,
        emit: (_, event) => events.push(event),
      });
      expect(app.setEnabled(caller, true)).toEqual({ enabled: true });
      return { app, controller };
    };
    const target = {
      controllerName: "Test", ssh: { user: daemon.user, host: "127.0.0.1", identityFile: daemon.identityFile, port: daemon.port },
      sshPin: daemon.hostKey,
    };
    async function pair(app: RemoteHostsService, capabilities: string) {
      const { pairingId } = app.startPairing(caller, target);
      expect(pairingId).toBeTruthy();
      const pairCode = () => {
        const event = events.find(e => e.kind === "pairing" && e.pairingId === pairingId && e.progress.step === "confirm-code");
        return event?.kind === "pairing" && event.progress.step === "confirm-code" ? event.progress.code.code : undefined;
      };
      await expect.poll(pairCode, { timeout: 15000 }).toBeTruthy();
      expect(app.answerPairing(caller, pairingId!, true)).toEqual({ ok: true });
      await waitConfirmed(profile);
      const approve = terminal(["connect", pairCode()!], [["Capabilities for web", capabilities], ["Type yes to approve", "yes"]]);
      expect(await approve.exit).toBe(0);
      await expect.poll(() => app.hosts(caller).hosts, { timeout: 15000 }).toHaveLength(1);
    }
    const first = open();
    service = first.app;
    await pair(service, provider ? "read edit create-workspace run-agent terminal" : "read edit create-workspace");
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
    const sha = git("rev-parse", "HEAD").trim();
    const read = (op: string, params: Record<string, unknown> = {}) => first.app.read(caller, hostId, op, dest, params);
    expect(await read("checkout.list")).toMatchObject({ ok: true, result: { paths: ["README.md"], truncated: false } });
    expect(await read("git.hasChanges")).toMatchObject({ ok: true, result: { changed: false } });
    expect(await read("git.log", { limit: 1 })).toMatchObject({ result: { commits: [{ sha, subject: "test" }] } });
    expect(await read("git.blame", { sha, path: "README.md" })).toMatchObject({ result: { lines: [{ line: 1, sha }] } });
    const local = { names: git("for-each-ref", "--format=%(refname:short)", "refs/heads").trim().split("\n"), truncated: false };
    const remote = { names: [], truncated: false };
    expect(await read("git.branches")).toMatchObject({ ok: true, result: local });
    expect(await read("git.remoteBranches")).toMatchObject({ ok: true, result: remote });
    expect(await read("git.listAllBranches")).toMatchObject({ ok: true, result: { local, remote } });
    expect(await read("git.tagList")).toMatchObject({ ok: true, result: { names: [], truncated: false } });
    expect(await read("git.stashList")).toMatchObject({ ok: true, result: { stashes: [], truncated: false } });
    writeFileSync(join(repo, "README.md"), "private body");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "stash", "push", "-m", "review");
    const stash = git("rev-parse", "refs/stash").trim();
    const page = await read("git.stashList", { limit: 1 });
    expect(page).toMatchObject({ ok: true, result: { stashes: [
      { index: 0, ref: "stash@{0}", sha: stash, date: expect.any(Number), message: "On main: review" },
    ], truncated: false } });
    expect(JSON.stringify(page)).not.toContain("private body");
    expect(git("rev-parse", "refs/stash").trim()).toBe(stash);
    for (const operation of ["git.createBranch", "git.tagCreate"]) {
      expect(await service.operate(caller, hostId, operation, dest, { name: "refused", expectedHead: sha }))
        .toMatchObject({ ok: false, reason: "capability-not-granted" });
    }
    expect(git("for-each-ref", "refs/heads/refused", "refs/tags/refused")).toBe("");
    const text = "saved ✓ " + randomUUID();
    const original = await service.read(caller, hostId, "checkout.read", dest, { path: "README.md" });
    expect(original).toMatchObject({ ok: true, result: { text: "original" } });
    const { digest } = original.result as { digest: string };
    expect(await service.operate(caller, hostId, "checkout.write", dest, { path: "README.md", text, expectedDigest: digest }))
      .toMatchObject({ ok: true });
    expect(await read("git.hasChanges")).toMatchObject({ result: { changed: true } });
    const paths = ["README.md"];
    expect(await service.operate(caller, hostId, "git.stage", dest, { paths })).toMatchObject({ ok: true });
    expect(await read("git.changeCounts")).toMatchObject({ result: { all: 1, uncommitted: 1, staged: 1, unstaged: 0 } });
    expect(await read("git.changeLineCounts")).toMatchObject({ result: { additions: 1, deletions: 1 } });
    expect(await service.operate(caller, hostId, "git.unstage", dest, { paths })).toMatchObject({ ok: true });
    expect(await read("git.changeCounts")).toMatchObject({ result: { all: 1, uncommitted: 1, staged: 0, unstaged: 1 } });
    expect(await service.operate(caller, hostId, "checkout.create", dest, { path: "example.txt", text })).toMatchObject({ ok: true });
    expect(await service.read(caller, hostId, "git.diff", dest, {}))
      .toMatchObject({ ok: true, result: { patch: expect.stringContaining("+" + text) } });
    const worktrees = git("worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree "));
    expect(worktrees).toHaveLength(2);
    const edited = worktrees[1]!.slice("worktree ".length);
    expect(readFileSync(join(edited, "README.md"), "utf8")).toBe(text);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("original");
    expect(existsSync(join(home, "example.txt"))).toBe(false);
    const bytes = Buffer.from([0, 255, 17, 4, 33, 95]);
    const upload = {
      uploadId: randomUUID(), path: "asset.bin", size: bytes.length,
      digest: createHash("sha256").update(bytes).digest("hex"), encoding: "base64",
    };
    const chunk = { ...upload, offset: 0, base64: bytes.subarray(0, 3).toString("base64") };
    expect(await service.operate(caller, hostId, "checkout.upload", dest, chunk))
      .toMatchObject({ ok: true, result: { state: "receiving", received: 3 } });
    expect(existsSync(join(edited, upload.path))).toBe(false);

    service.contentsEnded(caller.contents);
    expect(await service.read(caller, hostId, "workspace.get", dest, {})).toMatchObject({ ok: false, reason: "feature-off" });
    events.length = 0;
    service = open().app;
    expect(await service.connect(caller, hostId)).toMatchObject({ ok: true });
    expect(await service.operate(caller, hostId, "checkout.upload", dest, chunk))
      .toMatchObject({ ok: true, result: { state: "receiving", received: 3 } });
    expect(await service.operate(caller, hostId, "checkout.upload", dest, {
      ...upload, offset: 3, base64: bytes.subarray(3).toString("base64"),
    })).toMatchObject({ ok: true, result: { state: "written", digest: upload.digest } });
    const rename = { path: upload.path, to: "transferred.bin", expectedDigest: upload.digest };
    expect(await service.operate(caller, hostId, "checkout.rename", dest, { ...rename, expectedDigest: digest }))
      .toMatchObject({ ok: false });
    expect(await service.operate(caller, hostId, "checkout.rename", dest, rename)).toMatchObject({ ok: true });
    expect(existsSync(join(edited, upload.path))).toBe(false);
    expect(readFileSync(join(edited, rename.to))).toEqual(bytes);
    for (const root of [home, repo]) {
      expect(existsSync(join(root, upload.path))).toBe(false);
      expect(existsSync(join(root, rename.to))).toBe(false);
    }
    expect(await service.read(caller, hostId, "checkout.read", dest, { path: "example.txt" })).toMatchObject({ result: { text } });
    const context = { caller, events, hostId, workspaceId, edited, home, text, reopen: () => (service = open().app) };
    await provider?.run(service, context, "deny");
    cli("host", "stop");
    expect(await host.exit).toBe(0);
    await expect.poll(() => service!.hosts(caller).hosts[0]?.connected).toBe(false);
    events.length = 0;
    const resumed = await start();
    expect(await service.connect(caller, hostId)).toMatchObject({ ok: true });
    expect(events).toContainEqual(expect.objectContaining({ kind: "sync", mode: "resynced", hostId }));
    expect(await service.read(caller, hostId, "checkout.read", dest, { path: rename.to, encoding: "base64" }))
      .toMatchObject({ ok: true, result: { digest: upload.digest, base64: bytes.toString("base64") } });
    expect(await service.read(caller, hostId, "checkout.read", dest, { path: "example.txt" })).toMatchObject({ result: { text } });
    await provider?.run(service, context, "cancel");
    await provider?.run(service, context, "allow");
    if (provider) {
      const viewer = open(join(staging, "observer"));
      observer = viewer.app;
      await pair(observer, "read");
      expect(viewer.controller.paired()[0]!.controllerId).not.toBe(controllerId);
      expect(await observer.connect(caller, hostId)).toMatchObject({ ok: true });
    }
    const checkRevoked = await provider?.run(service, context, "revoke");
    cli("disconnect", controllerId);
    await expect.poll(() => service!.hosts(caller).hosts[0]?.state).toBe("access-revoked");
    if (provider) {
      if (!checkRevoked || !observer) throw new Error("Missing revocation observer");
      await checkRevoked(observer);
    }
    expect(await service.connect(caller, hostId)).toMatchObject({ ok: false, reason: "access-revoked" });
    cli("host", "stop");
    expect(await resumed.exit).toBe(0);
    provider?.verifyFinal(edited, home);
  } finally {
    observer?.contentsEnded(caller.contents);
    service?.contentsEnded(caller.contents);
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = previous;
    try { await daemon?.stop(); } finally {
      release();
      try { provider?.close(); } finally { fixture?.cleanup(); }
    }
  }
}, binary ? 210_000 : 100_000);
