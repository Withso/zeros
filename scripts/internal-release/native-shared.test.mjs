import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { hostProfileLayout, hostStateDbFile } from "../../apps/desktop/src/engine/host/profile";
import { generateDeviceKey } from "../../apps/desktop/src/engine/host/device-keys";
import * as identity from "../../apps/desktop/electron/remote-hosts/controller-identity";
import { RemoteHostController } from "../../apps/desktop/electron/remote-hosts/controller";
import { DevControllerRelay } from "../../apps/desktop/electron/remote-hosts/controller-relay";
import { controllerResources } from "../../apps/desktop/electron/remote-hosts/direct-controller";
import { RemoteHostsService } from "../../apps/desktop/electron/remote-hosts/service";
import { fixtureSealing } from "../../apps/desktop/electron/remote-hosts/__tests__/controller-fixtures";
import { enroll, journey, permissions, result } from "../../apps/desktop/electron/remote-hosts/__tests__/shared-host-cases";
import { install, localRelay } from "./shared-release.mjs";
import { checklist } from "./shared-checks.mjs";

const limit = { timeout: 45_000, interval: 200 };
const caller = { contents: 1, document: 1, appWindow: true };

// The simulated Mac peers have no Keychain or POSIX directory fsync on a Windows guest.
function portablePeers(roots) {
  const inside = path => roots.has(path) || roots.has(dirname(path)) && path.endsWith("github-approvals");
  const check = dir => { if (!inside(dir)) throw Error("Outside test peer"); };
  vi.spyOn(identity, "accountControllerProfile").mockImplementation(root => {
    check(root);
    return { root, keys: root, hosts: join(root, "hosts.json"), pins: root, sshRuns: root, uncertain: root };
  });
  const keys = new Map();
  vi.spyOn(identity, "sealedPairingKeys").mockImplementation(({ root }) => ({
    async create(alias) {
      const signer = generateDeviceKey().signer;
      keys.set(join(root, alias), signer);
      return signer;
    },
    async load(alias) { return keys.get(join(root, alias)); },
    forget(alias) { keys.delete(join(root, alias)); },
  }));
  vi.spyOn(identity, "ensurePrivateDirectory").mockImplementation(dir => { check(dir); mkdirSync(dir, { recursive: true }); return dir; });
  vi.spyOn(identity, "changeDirectory").mockImplementation((dir, fn) => { check(dir); return fn(); });
  vi.spyOn(identity, "readPrivateFile").mockImplementation((file, max = identity.CONTROLLER_FILE_LIMIT) => {
    check(dirname(file));
    if (!existsSync(file)) return null;
    const bytes = readFileSync(file);
    if (bytes.length > max) throw Error("Peer record too large");
    return bytes.toString("utf8");
  });
  vi.spyOn(identity, "writeNewPrivateFile").mockImplementation((file, text) => {
    check(dirname(file));
    writeFileSync(file, text, { flag: "wx", mode: 0o600 });
  });
}

async function pairedDevice(root, accountId, relay, admin, approvals) {
  const seal = fixtureSealing(), events = [];
  const make = () => {
    const resources = controllerResources(root, accountId, seal);
    return new RemoteHostController({
      ...resources, localOwner: undefined,
      confirmGithub: async request => { approvals.push(request.project); return true; },
      relay: new DevControllerRelay({ enabled: true, staging: relay.staging, keys: resources.keys, store: resources.store, sealing: seal }),
    });
  };
  let controller = make(), app;
  const { invitation } = await admin("invite");
  let code;
  const pairing = controller.pairRelay({ invitation, label: "Test", source: "copied-text", controllerName: "Peer",
    confirmCode: async view => { code = view.code; return true; } });
  await expect.poll(async () => (await admin("review")).offer?.confirmed, limit).toBe(true);
  const { offer } = await admin("review");
  await admin("approve", { pairingId: offer.pairingId, code, repositories: { web: permissions } });
  const paired = await pairing;
  if (!paired.ok) throw Error("Pairing failed");
  const { hostId, controllerKey, hostKey } = paired.host;
  controller.shutdown();
  return {
    accountId, controllerKey, hostKey,
    async connect() {
      controller = make();
      const session = randomUUID();
      app = new RemoteHostsService({ controller: () => controller, identity: () => ({ account: accountId, session }),
        authorizer: { entitled: () => true }, emit: (_, event) => events.push(event) });
      expect(app.setEnabled(caller, true)).toEqual({ enabled: true });
      result(await app.connect(caller, hostId));
    },
    close() { app?.contentsEnded(caller.contents); controller.shutdown(); app = undefined; },
    read: (name, dest, params = {}) => app.read(caller, hostId, name, dest, params),
    operate: (name, dest, params) => app.operate(caller, hostId, name, dest, params),
    answer: ask => app.answer(caller, hostId, { destination: { hostId, workspaceId: ask.workspaceId }, kind: ask.kind,
      requestId: ask.requestId, turnId: ask.turnId, resolverEpoch: ask.resolverEpoch }, { decision: "allow" }),
    snapshot: () => events.findLast(e => e.kind === "sync")?.snapshot,
    events: () => events.flatMap(e => e.kind === "event" ? [e.event] : []),
  };
}

async function untrustedTerminal(device, dest, isolated) {
  const response = await device.operate("PTY_CREATE", dest, { cols: 80, rows: 24 });
  if (!isolated) {
    expect(response).toMatchObject({ ok: false, reason: "isolation-unavailable" });
    return;
  }
  expect(process.platform).toBe("linux");
  const { terminalId } = result(response);
  try {
    const data = "test ! -r .git/config && test ! -s .git && printf 'sepa%s\\n' rated && cat README.md\r";
    result(await device.operate("PTY_WRITE", dest, { terminalId, data }));
    await expect.poll(async () => (await device.read("PTY_LIST", dest, { terminalId })).result?.output, limit)
      .toMatch(/separated[\r\n]+original/);
  } finally { result(await device.operate("PTY_KILL", dest, { terminalId })); }
}

it.runIf(!!process.env.ZEROS_SHARED_RUN)("checks two people on one signed, installed host", async () => {
  const root = realpathSync.native(process.env.ZEROS_SHARED_RUN);
  const checks = {}, cleanup = [], devices = [], approvals = [];
  const mark = key => {
    if (!checklist.includes(key)) throw Error("Unknown check");
    checks[key] = true;
    writeFileSync(join(root, "checks.json"), JSON.stringify(checks), { mode: 0o600 });
  };
  try {
    const host = await install(root, mark);
    cleanup.push(host.model.close);
    const relay = await localRelay(host, cleanup);
    let processHost = await relay.start("provision");
    const { hostId, profileId } = processHost.identity;
    await processHost.admin("approve-repository", { repositoryId: "web", root: host.repo });
    const roots = new Set([1, 2, 3].map(n => join(host.folder, "peer" + n)));
    if (process.platform === "win32" || process.env.ZEROS_TEST_PORTABLE_PEER === "1") portablePeers(roots);
    const firstId = randomUUID();
    for (const dir of roots) {
      mkdirSync(dir, { mode: 0o700 });
      devices.push(await pairedDevice(dir, devices.length === 2 ? randomUUID() : firstId, relay, processHost.admin, approvals));
    }
    const [first, second, other] = devices;
    expect(new Set(devices.map(device => device.controllerKey)).size).toBe(3);
    expect(new Set(devices.map(device => device.hostKey)).size).toBe(1);
    mark("paired");
    await relay.stop();
    const db = new Database(hostStateDbFile(hostProfileLayout(host.profile)), { fileMustExist: true });
    const plane = await enroll(db, { hostId, profileId, hostKey: first.hostKey }, devices).finally(() => db.close());
    const restart = async () => {
      for (const device of devices) device.close();
      await relay.stop();
      processHost = await relay.start("resume");
      expect(processHost.identity).toMatchObject({ hostId, profileId });
      await expect.poll(() => plane.asked.some(q => q.after === 1), limit).toBe(true);
      for (const device of devices) await device.connect();
    };
    await restart();
    const run = await journey({ hostId, first, second, other, agentId: "opencode", mark });
    const { dest, chatId, workspaceId, privateId } = run;
    expect(await first.operate("AGENT_PROMPT", dest, { chatId, prompt: "forged", sender: { accountId: other.accountId } }))
      .toMatchObject({ ok: false, reason: "invalid-params" });
    const live = run.running(first);
    expect(new Set(live.map(entry => entry.sender.accountId))).toEqual(new Set([firstId, other.accountId]));
    const status = async () => result(await first.read("git.status", dest));
    await run.share(first, workspaceId, other);
    expect(await run.visible(other)).toContain(workspaceId);
    result(await other.operate("git.stage", dest, { paths: ["README.md"] }));
    const commit = { message: "Shared change", expectedIndexFingerprint: (await status()).indexFingerprint };
    expect(await first.operate("git.commit", dest, commit)).toMatchObject({ error: { code: "git-actor-missing" } });
    const { sha } = result(await other.operate("git.commit", dest, commit));
    expect(host.git("show", "-s", "--format=%an %ae", sha)).toBe("Priya priya@example.invalid");
    await run.share(first, workspaceId);
    mark("author");
    const project = "example/web", push = { project, expectedHead: sha, expectedRemote: null };
    expect(await first.operate("git.push", dest, push)).toMatchObject({ reason: "github-not-set" });
    host.cli("host", "repositories", "github", "web", project, "--profile", host.profile);
    host.git("remote", "set-url", "origin", "git@github.com:other/repo.git");
    expect(await first.operate("git.push", dest, { ...push, project: "other/repo" })).toMatchObject({ reason: "publish-refused" });
    expect(plane.github).toHaveLength(0);
    expect(await first.operate("git.push", dest, push)).toMatchObject({ error: { code: "publish-refused" } });
    expect(await first.operate("git.fetch", dest, {})).toMatchObject({ error: { code: "github-unavailable" } });
    expect(approvals).toEqual([project]);
    expect(plane.github.map(i => [i.use, i.project])).toEqual([["push", project], ["fetch", project]]);
    mark("approvedRepository");

    const active = await run.send(first, "before restart");
    await run.permission(first, active.turnId);
    expect(processHost.provider()).toBe(true);
    mark("openCode");
    expect(await run.send(first, "retained")).toMatchObject({ state: "queued" });
    await run.stop(active.turnId);
    await expect.poll(() => first.events().some(e => e.kind === "done" && e.turnId === active.turnId), limit).toBe(true);
    const members = plane.facts.members;
    plane.publish({ members: [members[0], { ...members[1], trusted: false }] });
    await expect.poll(() => plane.asked.some(q => q.after === 2), limit).toBe(true);
    plane.reach(false);
    await restart();
    expect(await run.visible(other)).toEqual([privateId]);
    expect(await first.operate("git.fetch", dest, {})).toMatchObject({ error: { code: "github-unavailable" } });
    mark("offline");
    const history = result(await second.read("messages.window", dest, { chatId }));
    const transcript = second.snapshot().transcripts.find(row => row.workspaceId === workspaceId && row.chatId === chatId);
    const matches = result(await second.read("messages.search", dest, { query: "local check" }));
    for (const { sender, text, turnId } of live) {
      const entry = expect.objectContaining({ kind: "user", sender, text, turnId });
      expect(history.entries).toContainEqual(entry);
      expect(transcript.entries).toContainEqual(entry);
      expect(matches.hits).toContainEqual(expect.objectContaining({ sender, text, chatId }));
    }
    mark("history");
    const store = new Database(hostStateDbFile(hostProfileLayout(host.profile)), { readonly: true, fileMustExist: true });
    try {
      const rows = store.prepare("SELECT turn_id, source, payer_id, provider FROM host_turn_payers").all();
      const turns = [...live.map(entry => entry.turnId), active.turnId];
      expect(rows).toHaveLength(turns.length);
      for (const turn_id of turns) expect(rows).toContainEqual({ turn_id, source: "machine", payer_id: null, provider: "opencode" });
    } finally { store.close(); }
    mark("payer");
    const saved = result(await second.read("chats.queue", dest, { chatId }));
    expect(saved).toMatchObject({ paused: { reason: "stopped" }, waiting: [{ text: "retained", sender: { accountId: firstId } }] });
    expect(saved.waiting).toHaveLength(1);
    mark("restart");
    await run.share(first, workspaceId, other);
    expect(await run.visible(other)).toContain(workspaceId);
    expect(processHost.provider()).toBe(false);
    const before = host.model.seen.context.length;
    expect(await other.operate("AGENT_PROMPT", dest, { chatId, prompt: "must not start" }))
      .toMatchObject({ ok: false, reason: "isolation-unavailable" });
    expect(result(await other.read("workspace.access", dest)).may.agents).toBe(false);
    mark("untrustedAgent");
    for (let n = 0; n < 3; n++) { await delay(250); expect(processHost.provider()).toBe(false); }
    expect(result(await first.read("chats.queue", dest, { chatId }))).toEqual(saved);
    expect(host.model.seen.context).toHaveLength(before);
    mark("noProvider");
    await untrustedTerminal(other, { ...dest, workspaceId: privateId }, relay.isolated);
    checks.terminalOpened = relay.isolated;
    mark("terminal");
    plane.publish({ members });
    plane.reach(true);
    await expect.poll(() => plane.asked.some(q => q.after === 3), limit).toBe(true);
    expect(result(await second.operate("AGENT_RESUME_QUEUE", dest, { chatId }))).toEqual({ resumed: true });
    const promoted = () => run.running(first).filter(e => e.text === "retained");
    await expect.poll(() => promoted().length, limit).toBe(1);
    const turn = promoted()[0].turnId;
    await run.permission(second, turn);
    expect(result(await second.operate("AGENT_CANCEL", dest, { chatId, turnId: active.turnId }))).toEqual({ cancelled: false });
    expect(result(await second.operate("AGENT_STEER", dest, { chatId, turnId: active.turnId, prompt: "late" }))).toEqual({ state: "turn-ended" });
    await run.stop(turn);
    await expect.poll(() => first.events().some(e => e.kind === "done" && e.turnId === turn), limit).toBe(true);
    expect(promoted()).toHaveLength(1);
    mark("resumed");
    const removed = await run.send(other, "remove access");
    const pending = await run.permission(other, removed.turnId);
    const queued = await first.operate("AGENT_PROMPT", dest, { chatId, prompt: "remove me" });
    expect(queued).toMatchObject({ ok: true, result: { state: "queued" } });
    const remove = operationId => second.operate("AGENT_UNQUEUE", dest, { chatId, operationId });
    expect(result(await remove(queued.operationId))).toEqual({ removed: true });
    expect(result(await remove(run.running(first).find(entry => entry.turnId === removed.turnId).operationId))).toEqual({ removed: false });
    expect(result(await second.read("chats.queue", dest, { chatId })).waiting).toEqual([]);
    mark("lateActions");
    const waiting = await other.operate("AGENT_PROMPT", dest, { chatId, prompt: "revoked while waiting" });
    const eligible = await first.operate("AGENT_PROMPT", dest, { chatId, prompt: "still allowed" });
    for (const reply of [waiting, eligible]) expect(reply).toMatchObject({ ok: true, result: { state: "queued" } });
    expect(result(await second.read("chats.queue", dest, { chatId })).waiting).toMatchObject([
      { sender: { accountId: other.accountId, operationId: waiting.operationId } },
      { sender: { accountId: firstId, operationId: eligible.operationId } },
    ]);
    const calls = host.model.seen.context.length;
    plane.publish({ members: [members[0]] });
    await expect.poll(() => first.events().some(e => e.kind === "done" && e.turnId === removed.turnId && e.stopReason === "cancelled"), limit).toBe(true);
    expect((await other.answer(pending)).ok).toBe(false);
    expect((await other.read("workspace.list")).ok).toBe(false);
    mark("removal");
    const messages = id => first.events().filter(e => e.kind === "message" && e.operationId === id);
    await expect.poll(() => messages(waiting.operationId).map(e => e.state), limit).toEqual(["queued", "dropped"]);
    const next = () => run.running(first).find(e => e.operationId === eligible.operationId);
    await expect.poll(next, limit).toMatchObject({ sender: { accountId: firstId } });
    await expect.poll(() => second.events().some(e => e.kind === "permission" && e.turnId === next().turnId), limit).toBe(true);
    await run.stop(next().turnId);
    await expect.poll(() => first.events().some(e => e.kind === "done" && e.turnId === next().turnId), limit).toBe(true);
    expect(messages(waiting.operationId).map(e => e.state)).toEqual(["queued", "dropped"]);
    expect(messages(eligible.operationId).map(e => e.state)).toEqual(["queued", "running"]);
    expect(result(await first.read("chats.queue", dest, { chatId })).waiting).toEqual([]);
    const entries = result(await second.read("messages.window", dest, { chatId })).entries;
    const users = entries.filter(entry => entry.kind === "user");
    expect(users.some(row => row.sender?.operationId === waiting.operationId)).toBe(false);
    expect(users.filter(row => row.sender?.operationId === eligible.operationId)).toHaveLength(1);
    expect(host.model.seen.context).toHaveLength(calls + 1);
    mark("waitingRemoval");
  } finally {
    let failed = false;
    for (const device of devices) try { device.close(); } catch { failed = true; }
    for (const close of cleanup.reverse()) try { await close(); } catch { failed = true; }
    vi.restoreAllMocks();
    if (failed) throw Error("Cleanup failed");
  }
});
