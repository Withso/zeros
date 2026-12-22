import { execFileSync, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { randomToken } from "@zeros/protocol/relay/credentials";
import { REMOTE_OPERATIONS } from "@zeros/protocol/remote-host";
import { bundle, config } from "../../../../../apps/relay/test/staging-worker";
import { localRuntime } from "../../../../../apps/relay/test/workerd";
import { provision, rehearsal } from "../../../../../apps/relay/test/staging-run";
import { forwardCloudText, grantCloudText } from "../../../src/engine/host/cloud-text";
import { nodeRemoteCrypto, generateDeviceKey } from "../../../src/engine/host/device-keys";
import { createPrivateWindowsProfile } from "../../../src/engine/host/windows-profile";
import { RelayChildLink } from "../../../src/engine/transport/relay-child";
import { registerDevRoom, RelayConnector } from "../relay-connector";
import { HOST_OPERATION_PARAMS, HOST_READ_PARAMS } from "../../../src/engine/host/operation-params";
import { hostLaunchKeys } from "../host-launch-keys";
import * as identity from "../controller-identity";
import { internalController } from "../internal-controller";
import { startGitFixture } from "./git-http-fixture";
import { fixtureSealing } from "./controller-fixtures";
import { RemoteHostsService, type RemoteHostsEvent } from "../service";
import { installOpenCode } from "./installed-opencode";
import { offlineOpenCode } from "./scripted-opencode-model";

// The Windows guest hosts the real package. Its loopback peer has no Mac keychain or POSIX directory sync.
function fixturePeer(root: string) {
  if (process.platform === "win32") createPrivateWindowsProfile(root);
  else mkdirSync(root, { mode: 0o700 });
  const { accountControllerProfile, changeDirectory, readPrivateFile, writeNewPrivateFile } = identity;
  const signers = new Map<string, ReturnType<typeof generateDeviceKey>["signer"]>();
  vi.spyOn(identity, "accountControllerProfile").mockImplementation((dir, account) => {
    if (dir !== root) return accountControllerProfile(dir, account);
    expect(account).toBe("peer");
    return { root, keys: root, hosts: join(root, "hosts.json"), pins: root, sshRuns: root, uncertain: root };
  });
  vi.spyOn(identity, "sealedPairingKeys").mockReturnValue({
    async create(alias) {
      if (signers.has(alias)) throw new Error("Duplicate test pairing");
      const { signer } = generateDeviceKey();
      signers.set(alias, signer);
      return signer;
    },
    async load(alias) {
      const signer = signers.get(alias);
      if (!signer) throw new Error("Missing test pairing");
      return signer;
    },
    forget(alias) { signers.delete(alias); },
  });
  vi.spyOn(identity, "changeDirectory").mockImplementation((dir, change) => {
    return dir === root ? change() : changeDirectory(dir, change);
  });
  vi.spyOn(identity, "readPrivateFile").mockImplementation((file, limit = identity.CONTROLLER_FILE_LIMIT) => {
    if (dirname(file) !== root) return readPrivateFile(file, limit);
    try {
      const bytes = readFileSync(file);
      if (bytes.length > limit) throw new Error("Oversized peer record");
      return bytes.toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  });
  vi.spyOn(identity, "writeNewPrivateFile").mockImplementation((file, text) => {
    if (dirname(file) !== root) return writeNewPrivateFile(file, text);
    writeFileSync(file, text, { flag: "wx", mode: 0o600 });
  });
}

it.runIf(process.env.ZEROS_TEST_INSTALLED_RELAY === "1")("pairs an installed host over Relay, resumes without a controller socket and takes owner commands while running",
  () => exerciseHost(), 200_000);

const archive = process.env.ZEROS_TEST_RELAY_OPENCODE_ARCHIVE;
it.runIf(!!archive)("resumes managed OpenCode over Relay and edits only the approved worktree", () => exerciseHost(archive), 300_000);

async function exerciseHost(openCodeArchive?: string) {
  const signer = generateDeviceKey().signer;
  const peer = generateDeviceKey().signer;
  const run = { ...provision("free"), participants: { host: signer.publicKey, controller: peer.publicKey } };
  const worker = await bundle(run);
  const settings = config(run, true);
  const runtime = localRuntime(worker.dir, readFileSync(join(worker.dir, settings.main), "utf8"), settings.vars);
  const terminal = process.env.ZEROS_INSTALLED_TERMINAL === "1";
  const binary = (path: string) => ({ executable: realpathSync.native(path), sha256: createHash("sha256").update(readFileSync(path)).digest("hex") });
  const bubblewrap = process.env.ZEROS_TEST_BWRAP ? binary(process.env.ZEROS_TEST_BWRAP) : undefined;
  let consent: Awaited<ReturnType<typeof grantCloudText>> | undefined;
  const verified: boolean[] = [];
  let ownerClockOffset = 0;
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "win-shell-"));
  const root = join(dir, "private");
  const pkg = join(dir, "portable");
  const repo = join(dir, "repo");
  const env = { ...(openCodeArchive && offlineOpenCode), HOME: dir, USERPROFILE: dir, TMP: dir, TEMP: dir, TMPDIR: dir, PATH: process.env.PATH,
    ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot, APPDATA: join(dir, "Roaming"), LOCALAPPDATA: join(dir, "Local") }) };
  const profile = { userData: join(dir, "owner"), account: "owner", installation: randomUUID(),
    environment: "staging" as const, sealing: fixtureSealing() };
  let publishing: Record<string, unknown> | undefined;
  let upstream: Awaited<ReturnType<typeof startGitFixture>> | undefined;
  let provider: Awaited<ReturnType<typeof installOpenCode>> | undefined;
  let cleanup: (() => Promise<void>) | undefined;
  let remove: (() => Promise<unknown>) | undefined;
  let client: ReturnType<typeof internalController> | undefined;
  try {
    const { origin } = await runtime.ready;
    execFileSync(process.execPath, ["scripts/build-internal-host.mjs", pkg], { timeout: 60000 });
    if (openCodeArchive) provider = await installOpenCode({ folder: dir, profile: root, repo }, { archive: openCodeArchive });
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "ignore" });
    git("init", "-b", "main");
    // Host Git reads no global config: commits and merges take the repository's own identity.
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(join(repo, "README.md"), provider ? "original" : "initial");
    git("add", "README.md");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "seed");
    mkdirSync(profile.userData, { mode: 0o700 });
    expect(realpathSync.native(profile.userData)).toBe(profile.userData);
    const provisioned = await hostLaunchKeys(profile, "provision");
    const slot = await rehearsal(origin, run).reserveFor(0, provisioned.roomKey.publicKey);
    remove = slot.remove;
    const { roomId } = slot;
    const refused = fork(join(pkg, "zeros.cjs"), ["host", "relay"], {
      cwd: dir, serialization: "advanced", execArgv: ["--no-global-search-paths"], env,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    try {
      refused.send({ channel: "host-admin", id: randomUUID(), action: "start", mode: "provision",
        root: repo, token: randomToken(32), unlock: Buffer.alloc(32), environment: "staging",
        roomId, roomKey: provisioned.roomKey.publicKey });
      await expect.poll(() => refused.exitCode, { timeout: 5000 }).toBe(1);
    } finally { if (refused.exitCode === null) refused.kill(); }
    async function start(mode: "provision" | "resume") {
      const { roomKey, unlock } = mode === "provision" ? provisioned : await hostLaunchKeys(profile, mode);
      const token = randomToken(32);
      const stop = new AbortController();
      const child = fork(join(pkg, "zeros.cjs"), ["host", "relay"], {
        cwd: dir, serialization: "advanced", execArgv: ["--no-global-search-paths"], env,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      const ended = new Promise(resolve => child.once("exit", resolve));
      const link = new RelayChildLink(child);
      const connection: { current?: RelayConnector } = {};
      cleanup = async () => {
        stop.abort();
        await connection.current?.ended;
        if (child.connected) child.disconnect();
        const kill = setTimeout(() => child.kill(), 6000);
        try { expect(await ended).toBe(0); } finally { clearTimeout(kill); link.close(); }
      };
      const results = new Map<string, Record<string, unknown>>();
      child.on("message", (message: Record<string, unknown>) => {
        if (message.channel === "host-admin") results.set(String(message.id), message);
      });
      const admin = async (action: string, payload = {}) => {
        const id = randomUUID();
        child.send({ channel: "host-admin", id, action, ...payload });
        await expect.poll(() => results.has(id) || child.exitCode !== null, { timeout: 30_000 }).toBe(true);
        const reply = results.get(id);
        if (!reply?.ok) throw new Error("Installed host rejected " + action);
        return reply;
      };
      if (consent) forwardCloudText(child, consent);
      const result = await admin("start", { mode, unlock, token, root, terminal, cloud: consent?.grant, bubblewrap, publishing, environment: "staging", roomId, roomKey: roomKey.publicKey });
      unlock.fill(0);
      const options = { enabled: true, roomId, token, slot: slot.slot, runtimeDir: "", roomKey, link,
        staging: { origin, signer }, signal: stop.signal };
      if (mode === "provision") await registerDevRoom(options, slot.ticket);
      connection.current = await RelayConnector.connect(options);
      await admin("publish");
      return { admin, identity: result.identity };
    }
    const first = await start("provision");
    await first.admin("approve-repository", { repositoryId: "web", root: repo });
    const { invitation } = await first.admin("invite");
    const seal = fixtureSealing();
    const peerDir = join(dir, "peer");
    if (process.platform === "win32" || process.env.ZEROS_TEST_PORTABLE_PEER === "1") fixturePeer(peerDir);
    const controller = () => internalController(peerDir, "peer", seal, { staging: { origin, signer: peer } });
    client = controller();
    let code = "";
    const pairing = client.pairRelay({ invitation, label: "Host", source: "copied-text", controllerName: "Peer",
      confirmCode: async view => { code = view.code; return true; } });
    await expect.poll(async () => (await first.admin("review")).offer, { timeout: 15000 }).toMatchObject({ confirmed: true });
    const { offer } = await first.admin("review") as { offer: { pairingId: string } };
    const approval = await first.admin("approve", { pairingId: offer.pairingId, code, repositories: { web: ["read", "edit", "create-workspace", "terminal", "commit-local", "run-agent", "push-publish"] } });
    const paired = await pairing;
    if (!paired.ok) throw Error(paired.reason);
    const { hostId, controllerId } = paired.host;
    expect(approval).toMatchObject({ controllerId, grantEpoch: paired.host.grant.grantEpoch });
    const initial = await client.connect(hostId);
    if (!initial.ok) throw Error(initial.reading.state);
    const created = await initial.session.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" });
    expect(created.ok).toBe(true);
    const dest = { kind: "workspace" as const, hostId, workspaceId: (created.result as { workspaceId: string }).workspaceId };
    if (provider) {
      const path = "README.md", text = "before approval";
      const original = await initial.session.read("checkout.read", dest, { path });
      expect(original).toMatchObject({ ok: true, result: { text: "original" } });
      const { digest } = original.result as { digest: string };
      expect(await initial.session.operate("checkout.write", dest, { path, text, expectedDigest: digest })).toMatchObject({ ok: true });
      client.shutdown();
      const trees = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, env, encoding: "utf8" })
        .split(/\r?\n/).filter(line => line.startsWith("worktree "));
      expect(trees).toHaveLength(2);
      const caller = { contents: 7, document: 1, appWindow: true };
      const events: RemoteHostsEvent[] = [];
      const open = () => {
        const current = controller();
        client = current;
        const app = new RemoteHostsService({
          controller: () => current, identity: () => ({ account: "peer", session: "test" }),
          authorizer: { entitled: identity => identity.account === "peer" }, emit: (_, event) => events.push(event),
        });
        expect(app.setEnabled(caller, true)).toEqual({ enabled: true });
        return app;
      };
      let app = open();
      const context = { hostId, caller, events, reopen: () => app = open(), home: peerDir, text,
        workspaceId: dest.workspaceId, edited: trees[1]!.slice("worktree ".length) };
      expect(await app.connect(caller, hostId)).toMatchObject({ ok: true });
      await provider.run(app, context, "deny");
      app.contentsEnded(caller.contents);
      await cleanup!();
      cleanup = undefined;
      const resumed = await start("resume");
      app = open();
      expect(await app.connect(caller, hostId)).toMatchObject({ ok: true });
      await provider.run(app, context, "cancel");
      await provider.run(app, context, "allow");
      await resumed.admin("revoke", { controllerId });
      await expect.poll(() => app.hosts(caller).hosts[0]?.state).toBe("access-revoked");
      app.contentsEnded(caller.contents);
      return;
    }
    for (const [operation, capability] of Object.entries(REMOTE_OPERATIONS)) {
      if (Object.hasOwn(HOST_OPERATION_PARAMS, operation) || Object.hasOwn(HOST_READ_PARAMS, operation)) continue;
      const destination = capability === "create-workspace" ? { kind: "repository" as const, hostId, repositoryId: "web" } : dest;
      const reply = capability === "read"
        ? await initial.session.read(operation, destination)
        : await initial.session.operate(operation, destination);
      expect(reply, operation).toEqual({ ok: false, reason: "not-available" });
    }
    expect(client.uncertainSends(hostId)).toEqual([]);
    expect(await initial.session.operate("checkout.create", dest, { path: "sample.txt", text: "from peer" })).toMatchObject({ ok: true });
    expect(await initial.session.operate("git.fetch", dest, {})).toMatchObject({ ok: false, reason: "not-available" });
    client.shutdown();
    await cleanup!();
    cleanup = undefined;
    if (process.platform === "linux") {
      upstream = await startGitFixture(dir);
      publishing = {
        scope: { hostId, profileId: paired.host.profileId, controllerId, grantEpoch: paired.host.grant.grantEpoch,
          workspaceId: dest.workspaceId, bindingGeneration: 1, repositoryId: "web" },
        target: { kind: "loopback", port: upstream.port },
      };
    }
    if (process.env.ZEROS_TEST_INSTALLED_CLOUD === "1") {
      const scope = { hostId, profileId: paired.host.profileId, controllerId, grantEpoch: paired.host.grant.grantEpoch, repositoryId: "web" };
      let grantId = randomUUID();
      const consentId = randomUUID();
      const hostKey = paired.host.hostKey;
      consent = await grantCloudText({
        accountId: randomUUID(), expiresAt: Date.now() + 300_000, base: "https://example.invalid",
        editor: async () => { throw Error(); }, mirrorRecord: () => { throw Error(); }, post: async () => { throw Error(); }, relay: async () => { throw Error(); },
        sessionId: "synthetic", deviceRequest: async () => { throw Error(); }, deviceEvents: async () => { throw Error(); },
        agentRequest: async (action, value) => {
          if (action === "approve") return { id: grantId, consentId, expiresAt: Date.now() + 90_000 };
          if (action === "renew") {
            expect(value).toMatchObject({ grantId });
            grantId = randomUUID();
            return { id: grantId, consentId, expiresAt: Date.now() + 240_000 };
          }
          if (action === "revoke") return { ok: true };
          const request = value as { turnId: string; signature: string };
          const bytes = JSON.stringify(["zeros.remote.agent-text.v1", grantId, hostId, scope.profileId, controllerId,
            scope.grantEpoch, scope.repositoryId, "claude", "claude-haiku-4-5", request.turnId, "test"]);
          verified.push(nodeRemoteCrypto.verify(hostKey, Buffer.from(bytes), request.signature));
          return { ok: true, text: "cloud reply" };
        },
      }, { scope, hostKey, organizationId: randomUUID(), credentialId: randomUUID(), credentialRevision: 1,
        connectionRevision: 1, consent: "remote-provider-text", remember: true, provider: "claude", model: "claude-haiku-4-5" },
      () => Date.now() + ownerClockOffset);
    }
    const next = await start("resume");
    expect(next.identity).toEqual(first.identity);
    client = controller();
    const events: string[] = [];
    const restored = await client.connect(hostId, { onEvent: event => events.push(event.kind) });
    if (!restored.ok) throw Error(restored.reading.state);
    expect(restored.session.mode).toBe("resynced");
    expect(await restored.session.read("checkout.read", dest, { path: "sample.txt" })).toMatchObject({ result: { text: "from peer" } });
    if (upstream) {
      const { git: invoke, bare, calls } = upstream;
      const head = invoke("-C", repo, "rev-parse", "HEAD");
      const branch = "zeros/" + dest.workspaceId;
      const push = { expectedHead: head, expectedRemote: null, project: "test/published" };
      const { session } = restored;
      expect(await session.operate("git.push", dest, { ...push, force: true })).toMatchObject({ ok: false });
      expect(await session.operate("git.fetch", dest, { url: bare })).toMatchObject({ ok: false });
      expect(calls).toHaveLength(0);
      expect(await session.operate("git.fetch", dest, {})).toMatchObject({ ok: true, result: { state: "missing", branch } });
      upstream.dropPushReply();
      const lost = await session.operate("git.push", dest, push);
      expect(lost).toMatchObject({ ok: false, reason: "outcome-unknown", operationId: expect.any(String) });
      expect(await session.statusOf(lost.operationId!)).toMatchObject({ result: { state: "unknown" } });
      expect(await session.retry(lost.operationId!)).toMatchObject({ ok: false });
      expect(calls.filter(url => url.endsWith("/git-receive-pack"))).toHaveLength(1);
      const firstPush = await session.operate("git.push", dest, { ...push, expectedRemote: head });
      expect(firstPush).toMatchObject({ ok: true, result: { state: "published", branch, sha: head } });
      expect(invoke("--git-dir", bare, "rev-parse", branch)).toBe(head);
      expect(await session.operate("git.fetch", dest, {})).toMatchObject({ ok: true, result: { state: "fetched", branch, sha: head } });
      const other = join(dir, "other");
      invoke("clone", "--branch", branch, bare, other);
      writeFileSync(join(other, "README.md"), "other writer");
      invoke("-C", other, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-am", "other");
      invoke("-C", other, "push", "origin", branch);
      const moved = invoke("-C", other, "rev-parse", "HEAD");
      expect(await session.operate("git.push", dest, { ...push, expectedRemote: head })).toMatchObject({
        ok: true, result: { state: "conflict", branch, sha: moved },
      });
      expect(await session.operate("git.fetch", dest, {})).toMatchObject({ ok: true, result: { state: "fetched", branch, sha: moved } });
      expect(await session.operate("git.push", dest, { ...push, expectedRemote: moved })).toMatchObject({
        ok: true, result: { state: "conflict", branch, sha: moved },
      });
      expect(invoke("--git-dir", bare, "rev-parse", branch)).toBe(moved);
      expect(invoke("-C", repo, "rev-parse", "refs/remotes/zeros/" + dest.workspaceId)).toBe(moved);
      expect(invoke("-C", repo, "rev-parse", "HEAD")).toBe(head);
      const merge = { expectedHead: head, expectedTarget: moved, mode: "ff-only" };
      expect(await session.operate("git.merge", dest, merge)).toMatchObject({ ok: true, result: { state: "dirty" } });
      const saved = await session.read("checkout.read", dest, { path: "sample.txt" });
      expect(await session.operate("checkout.delete", dest, { path: "sample.txt",
        expectedDigest: (saved.result as { digest: string }).digest })).toMatchObject({ ok: true });
      expect(await session.operate("git.merge", dest, { ...merge, expectedHead: moved })).toMatchObject({ ok: false });
      expect(await session.operate("git.merge", dest, merge)).toMatchObject({ ok: true,
        result: { state: "merged", sha: moved } });
      expect(await session.read("checkout.read", dest, { path: "README.md" })).toMatchObject({
        result: { text: "other writer" },
      });
      // Both writers change the same line: merge, resolve on the host, continue and publish the result.
      const readme = async () => (await session.read("checkout.read", dest, { path: "README.md" })).result as { text: string; digest: string };
      const status = async (params = {}) => (await session.read("git.status", dest, params)).result as { indexFingerprint: string; operation?: unknown };
      const save = async (text: string) => {
        expect(await session.operate("checkout.write", dest, { path: "README.md", text, expectedDigest: (await readme()).digest }))
          .toMatchObject({ ok: true });
        expect(await session.operate("git.stage", dest, { paths: ["README.md"] })).toMatchObject({ ok: true });
      };
      await save("host writer");
      const committed = await session.operate("git.commit", dest, { message: "host", expectedIndexFingerprint: (await status()).indexFingerprint });
      const ours = (committed.result as { sha: string }).sha;
      writeFileSync(join(other, "README.md"), "other again");
      invoke("-C", other, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-am", "again");
      invoke("-C", other, "push", "origin", branch);
      const theirs = invoke("-C", other, "rev-parse", "HEAD");
      expect(await session.operate("git.fetch", dest, {})).toMatchObject({ ok: true, result: { state: "fetched", sha: theirs } });
      const integrate = { mode: "merge", expectedHead: ours, expectedTarget: theirs };
      expect(await session.operate("git.merge", dest, { ...integrate, mode: "ff-only" })).toMatchObject({ result: { state: "diverged" } });
      expect(await session.operate("git.merge", dest, integrate)).toMatchObject({ ok: true,
        result: { state: "conflicted", sha: ours, conflicts: ["README.md"] } });
      expect((await status({ includeOperation: true })).operation).toEqual({ kind: "merge", target: theirs });
      const abort = { kind: "merge", expectedTarget: theirs, expectedIndexFingerprint: (await status()).indexFingerprint };
      expect(await session.operate("git.abort", dest, { ...abort, expectedIndexFingerprint: "0".repeat(64) }))
        .toMatchObject({ ok: false });
      expect((await status({ includeOperation: true })).operation).toEqual({ kind: "merge", target: theirs });
      expect(await session.operate("git.abort", dest, abort))
        .toMatchObject({ ok: true, result: { state: "aborted", kind: "merge", sha: ours } });
      expect((await readme()).text).toBe("host writer");
      expect(await session.operate("git.merge", dest, integrate)).toMatchObject({ ok: true,
        result: { state: "conflicted", sha: ours, conflicts: ["README.md"] } });
      expect(await session.read("git.show", dest, { stage: 3, path: "README.md" })).toMatchObject({ result: { text: "other again" } });
      await save("both writers");
      const concluded = await session.operate("git.continue", dest, { kind: "merge", expectedTarget: theirs,
        expectedIndexFingerprint: (await status()).indexFingerprint });
      expect(concluded).toMatchObject({ ok: true, result: { state: "merged" } });
      const joined = (concluded.result as { sha: string }).sha;
      expect(invoke("-C", repo, "rev-list", "--parents", "-n", "1", joined).split(" ").slice(1)).toEqual([ours, theirs]);
      expect(await session.operate("git.push", dest, { ...push, expectedHead: joined, expectedRemote: theirs })).toMatchObject({
        ok: true, result: { state: "published", branch, sha: joined },
      });
      expect(invoke("--git-dir", bare, "show", branch + ":README.md")).toBe("both writers");
      const current = await session.read("workspace.get", dest);
      expect(current.ok).toBe(true);
      const workspaceBranch = (current.result as { branch: string }).branch;
      expect(invoke("-C", repo, "worktree", "list", "--porcelain").split("\n")).toContain("branch refs/heads/" + workspaceBranch);
      const ref = { name: "review-branch", expectedHead: joined };
      expect(await session.operate("git.createBranch", dest, ref)).toMatchObject({ ok: true, result: { name: ref.name, sha: joined } });
      expect(await session.operate("git.tagCreate", dest, { name: "review-tag", expectedHead: joined }))
        .toMatchObject({ ok: true, result: { name: "review-tag", sha: joined } });
      expect(invoke("-C", repo, "rev-parse", "refs/tags/review-tag")).toBe(joined);
      expect(await session.read("git.tagList", dest)).toMatchObject({ ok: true, result: { names: ["review-tag"] } });
      expect(await session.read("git.branches", dest)).toMatchObject({ ok: true, result: { names: expect.arrayContaining([ref.name, workspaceBranch]) } });
      expect(await session.operate("git.checkoutBranch", dest, { ...ref, expectedTarget: ours })).toMatchObject({ ok: false });
      expect(await session.read("workspace.get", dest)).toMatchObject({ result: { branch: workspaceBranch } });
      for (const name of [ref.name, workspaceBranch]) {
        expect(await session.operate("git.checkoutBranch", dest, { name, expectedHead: joined, expectedTarget: joined }))
          .toMatchObject({ ok: true, result: { name, sha: joined } });
        expect(await session.read("workspace.get", dest)).toMatchObject({ result: { branch: name } });
        expect(invoke("-C", repo, "worktree", "list", "--porcelain").split("\n")).toContain("branch refs/heads/" + name);
        expect(invoke("-C", repo, "branch", "--show-current")).toBe("main");
      }
      expect(await session.operate("checkout.create", dest, { path: "sample.txt", text: "from peer" })).toMatchObject({ ok: true });
    }
    const createTerminal = await restored.session.operate("PTY_CREATE", dest, { cols: 80, rows: 24 });
    expect(createTerminal.ok).toBe(terminal);
    if (terminal) {
      const { terminalId } = createTerminal.result as { terminalId: string };
      const data = process.platform === "win32" ? "type sample.txt\r" : "cat sample.txt\r";
      expect(await restored.session.operate("PTY_WRITE", dest, { terminalId, data })).toMatchObject({ ok: true });
      await expect.poll(async () => (await restored.session.read("PTY_LIST", dest, { terminalId })).result,
        { timeout: 15000 }).toMatchObject({ output: expect.stringContaining("from peer") });
      expect(await restored.session.operate("PTY_RESIZE", dest, { terminalId, cols: 120, rows: 30 })).toMatchObject({ ok: true });
      const sibling = await restored.session.operate("PTY_CREATE", dest, { cols: 80, rows: 24 });
      expect(sibling.ok).toBe(true);
      expect(sibling.result).not.toEqual({ terminalId });
      expect(await restored.session.operate("PTY_KILL", dest, { terminalId })).toMatchObject({ ok: true, result: { terminalId } });
      expect(await restored.session.read("PTY_LIST", dest)).toMatchObject({ ok: true, result: { terminals: [sibling.result] } });
      expect(await restored.session.operate("PTY_WRITE", dest, { terminalId, data })).toMatchObject({ ok: false });
    }
    let last = next;
    let session = restored.session;
    if (consent) {
      const chatId = randomUUID();
      expect(await restored.session.operate("chats.upsert", dest, { chat: { chatId } })).toMatchObject({
        ok: true, result: { chat: { agentId: "claude" } },
      });
      const prompt = () => session.operate("AGENT_PROMPT", dest, { prompt: "test", chatId });
      const messages = async () => (await session.read("messages.window", dest, { chatId })).result;
      expect(await prompt()).toMatchObject({ ok: true });
      await expect.poll(messages).toMatchObject({ entries: [{ kind: "user" }, { text: "cloud reply" }, { stopReason: "end_turn" }] });
      // Renewal is an explicit owner action across a graceful host restart.
      ownerClockOffset = 91_000;
      await expect(consent.renew()).rejects.toThrow();
      client.shutdown();
      await cleanup!();
      cleanup = undefined;
      const prior = consent.grant.grantId;
      expect((await consent.renew()).grantId).not.toBe(prior);
      last = await start("resume");
      client = controller();
      const resumed = await client.connect(hostId);
      if (!resumed.ok) throw Error(resumed.reading.state);
      session = resumed.session;
      expect(await prompt()).toMatchObject({ ok: true });
      await expect.poll(messages).toMatchObject({ entries: [{}, {}, {}, {}, { text: "cloud reply" }, { stopReason: "end_turn" }] });
      await consent.revoke();
      expect(await prompt()).toMatchObject({ ok: true });
      await expect.poll(messages).toMatchObject({ entries: [{}, {}, {}, {}, {}, {}, {}, {}, { stopReason: "cancelled" }] });
      expect(verified).toEqual([true, true]);
      consent = undefined;
    }
    if (process.env.ZEROS_TEST_RETIRED_WORKSPACE === "1") {
      const manage = (...args: string[]) => execFileSync(process.execPath, [
        "--no-global-search-paths", join(pkg, "zeros.cjs"), "host", "workspaces", ...args, "--profile", root,
      ], { cwd: dir, env, encoding: "utf8", timeout: 60_000, stdio: "pipe" });
      const retire = () => manage("retire", dest.workspaceId, "--generation", "1");
      const worktrees = () => execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, env, encoding: "utf8" });
      const before = worktrees();
      // The running host answers through its admin channel and keeps serving.
      expect(retire()).toContain("retained");
      expect(worktrees()).toBe(before);
      expect((await session.read("workspace.get", dest)).ok).toBe(false);
      expect((await session.read("checkout.read", dest, { path: "sample.txt" })).ok).toBe(false);
      expect(JSON.parse(manage("list")).workspaces).toEqual([
        { workspaceId: dest.workspaceId, repositoryId: "web", generation: 1, retired: true, removal: null },
      ]);
      const removal = () => manage("remove", dest.workspaceId, "--generation", "1", "--discard-changes");
      const removed = removal();
      expect(removed).toBe("Checkout removed. The branch was kept. Receipts, transcripts and the retired workspace ID remain on this host.\n");
      expect(worktrees().split("\n").filter(line => line.startsWith("worktree "))).toHaveLength(1);
      expect(JSON.parse(manage("list")).workspaces).toEqual([
        { workspaceId: dest.workspaceId, repositoryId: "web", generation: 1, retired: true, removal: "complete" },
      ]);
      client.shutdown();
      await cleanup!();
      cleanup = undefined;
      expect(removal).toThrow();
      last = await start("resume");
      client = controller();
      const after = await client.connect(hostId);
      if (!after.ok) throw Error(after.reading.state);
      session = after.session;
      expect(await session.read("workspace.list")).toMatchObject({ ok: true, result: { workspaces: [] } });
    }
    await last.admin("revoke", { controllerId: approval.controllerId });
    expect(await session.ended).toMatchObject({ state: "access-revoked" });
  } finally {
    provider?.close();
    client?.shutdown();
    vi.restoreAllMocks();
    try { await cleanup?.(); } finally {
      try { await remove?.(); } finally {
        await upstream?.close();
        await runtime.dispose();
        worker.dispose();
        if (openCodeArchive && process.platform !== "win32") execFileSync("chmod", ["-R", "u+rwX", dir]);
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}
