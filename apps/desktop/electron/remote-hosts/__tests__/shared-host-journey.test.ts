import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { REMOTE_PROTOCOL, type RemoteCapability, type RemoteDestination } from "@zeros/protocol/remote-host";
import { type RemoteDirectory } from "@zeros/protocol/remote-directory";
import { REMOTE_DEVICE_KEY_VERSIONS, signRemoteAdmission, verifyRemoteWelcome, type RemoteIntroduction } from "@zeros/protocol/remote-pairing";
import { generateDeviceKey, newRemoteNonce, nodeRemoteCrypto } from "../../../src/engine/host/device-keys";
import { answerRequest, Client, HOST, operation, PROFILE, startHarness, tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { HostDirectoryStore } from "../../../src/engine/host/directory-store";
import { hostProfileLayout, hostStateDbFile } from "../../../src/engine/host/profile";
import { HostRepositories } from "../../../src/engine/host/repositories";
import { askDirectoryAt } from "../../../src/engine/host/directory-requests";
import { HostDirectory } from "../../../src/engine/host/host-directory";
import { loopbackDirectory } from "../../../src/engine/host/__tests__/directory-fixtures";
import { callHostAdmin } from "../../../src/engine/host/admin-channel";
import type { RemoteHostEvent } from "../../../src/engine/host/adapter";
import { RemoteHostController, type RemoteCallResult } from "../controller";
import { controllerResources } from "../direct-controller";
import { openHostAt } from "../local-carrier";
import { RemoteHostsService, type RemoteHostsEvent } from "../service";
import { fixtureSealing } from "./controller-fixtures";
import { installOpenCode } from "./installed-opencode";
import { installedDirectHost } from "./installed-direct-host";
import { GRANT } from "./relay-journey-handover";
import { promptFor } from "./scripted-opencode-model";

const permissions: RemoteCapability[] = [...GRANT, "push-publish"];

type Permission = Extract<RemoteHostEvent, { kind: "permission" }>;
type Device = {
  accountId: string;
  read(name: string, destination?: RemoteDestination): Promise<RemoteCallResult>;
  operate(name: string, destination: RemoteDestination, params: object): Promise<RemoteCallResult>;
  answer(ask: Permission): Promise<RemoteCallResult>;
  events(): RemoteHostEvent[];
};
type World = {
  hostId: string;
  first: Device;
  second: Device;
  other: Device;
  agentId: string;
  prepareAgent?(): Promise<void>;
};

function result<T>(reply: RemoteCallResult): T {
  if (!reply.ok) throw new Error("Host refused request: " + reply.reason);
  return reply.result as T;
}

async function enroll(db: Database.Database, audience: RemoteDirectory["audience"], devices: { accountId: string; controllerKey: string }[]) {
  const machineId = randomUUID(), projectId = randomUUID();
  const plane = await loopbackDirectory(audience, {
    revision: 1, maxAgeMs: 86_400_000,
    machine: { machineId, ownerId: randomUUID(), kind: "organization", trustedPeople: true, offlineHistory: "prohibited" },
    projects: [{ projectId, name: "Project" }],
    members: [...new Set(devices.map(d => d.accountId))].map((accountId, i) => ({
      accountId, name: i ? "Priya" : "Arun", role: "member", trusted: true, fullTerminal: false, git: null,
      projects: [{ projectId, revision: 1, capabilities: permissions, otherWorkspaces: true, workspaceLimit: null }],
      devices: devices.filter(d => d.accountId === accountId).map(d => d.controllerKey),
    })),
  });
  onTestFinished(plane.close);
  new HostDirectoryStore(db).enroll({ machineId, origin: plane.origin, trust: plane.trust, personalOwner: null }, Date.now());
  db.prepare("INSERT INTO host_repository_projects VALUES ('web', ?, 0)").run(projectId);
  return plane;
}

async function journey({ hostId, first, second, other, agentId, prepareAgent }: World) {
  const create = async (device: Device) => result<{ workspaceId: string }>(await device.operate(
    "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {})).workspaceId;
  const workspaceId = await create(first);
  const privateId = await create(other);
  const workspace = (id: string): RemoteDestination => ({ kind: "workspace", hostId, workspaceId: id });
  const dest = workspace(workspaceId);
  const visible = async (device: Device) => result<{ workspaces: { workspaceId: string }[] }>(
    await device.read("workspace.list")).workspaces.map(row => row.workspaceId).sort();
  for (const [device, own, hidden] of [[first, workspaceId, privateId], [other, privateId, workspaceId]] as const) {
    expect.soft(await visible(device), "private workspace list").toEqual([own]);
    const missing = await device.read("workspace.get", workspace(randomUUID()));
    expect(missing).toMatchObject({ ok: false, reason: "unknown-workspace" });
    expect.soft(await device.read("workspace.get", workspace(hidden)), "guessed private id").toEqual(missing);
  }
  expect(await visible(second), "second device of first person").toEqual([workspaceId]);
  const share = async (owner: Device, id: string, recipient?: Device) => {
    const destination = workspace(id);
    const { sharing } = result<{ sharing: { revision: number } }>(await owner.read("workspace.access", destination));
    result(await owner.operate("workspace.share", destination, {
      expectedRevision: sharing.revision, visibility: recipient ? "shared" : "private", accounts: recipient ? [recipient.accountId] : [],
    }));
  };
  await share(other, privateId, first);
  expect(await visible(second)).toEqual([workspaceId, privateId].sort());
  await share(other, privateId);
  expect(await visible(first)).toEqual([workspaceId]);
  await share(first, workspaceId, other);
  expect(await visible(other)).toEqual([workspaceId, privateId].sort());
  const denied = await other.operate("workspace.share", dest, { expectedRevision: 2, visibility: "private", accounts: [] });
  expect(denied).toMatchObject({ ok: false, error: { code: "owner-required" } });
  const stale = await first.operate("workspace.share", dest, { expectedRevision: 1, visibility: "private", accounts: [] });
  expect(stale).toMatchObject({ ok: false, error: { code: "access-changed" } });
  expect(await visible(other)).toEqual([workspaceId, privateId].sort());
  await prepareAgent?.();
  const chatId = randomUUID();
  result(await first.operate("chats.upsert", dest, { chat: { chatId, title: "Shared work", agentId } }));
  type Receipt = { state: "started"; turnId: string } | { state: "queued"; ahead: number };
  const send = async (device: Device, prompt: string) => result<Receipt>(
    await device.operate("AGENT_PROMPT", dest, { chatId, prompt }));
  const permission = async (device: Device, turnId: string) => {
    const ask = () => device.events().find((event): event is Permission =>
      event.kind === "permission" && event.turnId === turnId && event.chatId === chatId && event.workspaceId === workspaceId);
    await expect.poll(() => {
      if (device.events().some(event => event.kind === "message" && event.state === "dropped")) return "dropped";
      const done = device.events().find(event => event.kind === "done" && event.turnId === turnId);
      if (done?.kind === "done" && !ask()) return done.stopReason;
      return !!ask();
    }, { timeout: 45_000 }).not.toBe(false);
    if (!ask()) throw new Error("Ended before permission " + device.events().map(event =>
      event.kind === "done" ? event.stopReason : event.kind === "update" ? event.update.sessionUpdate : event.kind === "message" ? event.state : event.kind).join(","));
    return ask()!;
  };
  const stop = async (id: string) => expect(result(await first.operate("AGENT_CANCEL", dest, { chatId, turnId: id })))
    .toEqual({ cancelled: true });
  const running = (device: Device) => device.events().filter((event): event is Extract<RemoteHostEvent, { kind: "message" }> =>
    event.kind === "message" && event.chatId === chatId && event.state === "running");
  const sent = await Promise.all([send(first, promptFor("cancel")), send(other, promptFor("deny"))]);
  expect(sent.map(receipt => receipt.state).sort()).toEqual(["queued", "started"]);
  const index = sent.findIndex(receipt => receipt.state === "started");
  const winner = sent[index]!;
  if (winner.state !== "started") throw new Error("No running turn");
  await permission(index === 0 ? first : other, winner.turnId);
  await stop(winner.turnId);
  await expect.poll(() => first.events().some(event => event.kind === "done" && event.turnId === winner.turnId)).toBe(true);
  expect(running(first)).toHaveLength(1);
  const takeover = await send(first, promptFor("allow"));
  if (takeover.state !== "started") throw new Error("The stopper did not get the next turn");
  const ask = await permission(second, takeover.turnId);
  expect(running(first).map(event => event.text)).toEqual([promptFor(index === 0 ? "cancel" : "deny"), promptFor("allow")]);
  expect(other.events().some(event => event.kind === "permission" && event.turnId === takeover.turnId)).toBe(false);
  expect((await other.answer(ask)).ok).toBe(false);
  expect(result(await second.answer(ask))).toMatchObject({ answered: true });
  await expect.poll(() => running(first).length, { timeout: 45_000 }).toBe(3);
  const next = running(first)[2]!;
  expect(next.sender.accountId).toBe(index === 0 ? other.accountId : first.accountId);
  expect(next.sender.name).toBe(index === 0 ? "Priya" : "Arun");
  expect(next.text).toBe(promptFor(index === 0 ? "deny" : "cancel"));
  await permission(index === 0 ? other : second, next.turnId!);
  await stop(next.turnId!);
  await expect.poll(() => first.events().some(event => event.kind === "done" && event.turnId === next.turnId), { timeout: 10_000 }).toBe(true);
  const last = await send(other, promptFor("revoke"));
  if (last.state !== "started") throw new Error("The other person could not take over");
  const revokedTurn = last.turnId;
  const pending = await permission(other, revokedTurn);
  await share(first, workspaceId);
  await expect.poll(() => first.events().some(event => event.kind === "done" &&
    event.turnId === revokedTurn && event.stopReason === "cancelled"), { timeout: 10_000 }).toBe(true);
  expect((await other.answer(pending)).ok).toBe(false);
  expect(await visible(other)).toEqual([privateId]);
  expect(await other.read("workspace.get", dest)).toMatchObject({ ok: false, reason: "unknown-workspace" });
}

it.runIf(process.platform === "linux" && process.env.ZEROS_TEST_SHARED_HOST === "1")(
  "shares one installed host between two accounts and three paired devices", async () => {
    const host = await installedDirectHost({ localModel: true });
    let running = host.host;
    onTestFinished(async () => {
      try { host.cli("host", "stop"); await running.exit; } finally { host.cleanup(); }
    });
    host.git("remote", "add", "origin", "https://github.com/example/web.git");
    const status = await callHostAdmin(host.profile, { op: "status" }) as { status: { hostId: string; profileId: string } };
    const { hostId, profileId } = status.status;
    const caller = { contents: 1, document: 1, appWindow: true };
    const confirmed: string[] = [];
    async function device(accountId: string) {
      const resources = controllerResources(join(host.staging, randomUUID()), accountId, fixtureSealing());
      const controller = new RemoteHostController({ ...resources,
        confirmGithub: async request => { confirmed.push(request.project); return true; }, localOwner: undefined, openLocal: () => openHostAt(host.profile) });
      const events: RemoteHostsEvent[] = [];
      const session = randomUUID();
      const app = new RemoteHostsService({ controller: () => controller, identity: () => ({ account: accountId, session }),
        authorizer: { entitled: () => true }, emit: (_, event) => events.push(event) });
      onTestFinished(() => { app.contentsEnded(caller.contents); controller.shutdown(); });
      expect(app.setEnabled(caller, true)).toEqual({ enabled: true });
      const pairing = app.startPairing(caller, { carrier: "local", profileId, controllerName: "Desktop" });
      if (!pairing.ok || !pairing.pairingId) throw new Error("The app did not start pairing");
      const progress = () => events.flatMap(event => event.kind === "pairing" && event.pairingId === pairing.pairingId ? [event.progress] : []);
      await expect.poll(() => progress().some(step => step.step === "confirm-code"), { timeout: 15_000 }).toBe(true);
      const shown = progress().find(step => step.step === "confirm-code")!;
      expect(app.answerPairing(caller, pairing.pairingId, true).ok).toBe(true);
      const offer = async () => (await callHostAdmin(host.profile, { op: "pairing.pending" }) as {
        pairings: { pairingId: string; state: string; comparisonCode: string }[];
      }).pairings[0];
      await expect.poll(async () => (await offer())?.state, { timeout: 15_000 }).toBe("confirmed");
      const pending = (await offer())!;
      expect(pending.comparisonCode === shown.code.code).toBe(true);
      const approved = await callHostAdmin(host.profile, { op: "pairing.approve", pairingId: pending.pairingId, repositories: { web: permissions } });
      expect(approved.ok).toBe(true);
      await expect.poll(() => progress().some(step => step.step === "approved"), { timeout: 15_000 }).toBe(true);
      const { controllerKey, hostKey } = resources.store!.get(hostId)!;
      return {
        accountId, controllerKey, hostKey, connect: async () => result(await app.connect(caller, hostId)),
        read: (name, dest) => app.read(caller, hostId, name, dest, {}),
        operate: (name, dest, params) => app.operate(caller, hostId, name, dest, params),
        answer: ask => {
          const target = { destination: { hostId, workspaceId: ask.workspaceId }, kind: ask.kind,
            requestId: ask.requestId, turnId: ask.turnId, resolverEpoch: ask.resolverEpoch };
          return app.answer(caller, hostId, target, { decision: "allow" });
        },
        events: () => events.flatMap(event => event.kind === "event" ? [event.event] : []) as RemoteHostEvent[],
      } satisfies Device & { controllerKey: string; hostKey: string; connect(): Promise<unknown> };
    }
    const first = await device(randomUUID()), second = await device(first.accountId), other = await device(randomUUID());
    host.cli("host", "stop");
    expect(await running.exit).toBe(0);
    const db = new Database(hostStateDbFile(hostProfileLayout(host.profile)), { fileMustExist: true });
    const plane = await enroll(db, { hostId, profileId, hostKey: first.hostKey }, [first, second, other]).finally(() => db.close());
    running = await host.start();
    await expect.poll(() => plane.asked.some(q => q.after === 1), { timeout: 10_000 }).toBe(true);
    await Promise.all([first.connect(), second.connect(), other.connect()]);
    await journey({ hostId, first, second, other, agentId: "opencode",
      async prepareAgent() {
        const archive = process.env.ZEROS_TEST_OPENCODE_ARCHIVE;
        const source = archive ? { archive } : process.env.ZEROS_TEST_INSTALLED_OPENCODE;
        if (!source) throw new Error("Provide the pinned OpenCode archive or executable for the loopback model");
        const model = await installOpenCode(host, source);
        onTestFinished(model.close);
        const inventory = result<{ agents: { provider: string; allowed: boolean; unavailable: string[] }[] }>(await first.read("agents.list", undefined));
        const row = inventory.agents.find(a => a.provider === "opencode");
        if (!row?.allowed || row.unavailable.length) throw new Error("OpenCode unavailable " + row?.unavailable.join(","));
      },
    });
    const own = result<{ workspaces: { workspaceId: string }[] }>(await first.read("workspace.list", undefined)).workspaces[0]!;
    const dest = { hostId, workspaceId: own.workspaceId, kind: "workspace" as const };
    const push = { project: "example/web", expectedHead: host.git("rev-parse", "HEAD").trim(), expectedRemote: null };
    expect(await first.operate("git.push", dest, push)).toMatchObject({ reason: "github-not-set" });
    host.cli("host", "repositories", "github", "web", push.project);
    host.git("remote", "set-url", "origin", "git@github.com:other/repo.git");
    expect(await first.operate("git.push", dest, { ...push, project: "other/repo" })).toMatchObject({ reason: "publish-refused" });
    expect(confirmed).toEqual([]);
    expect(plane.github).toHaveLength(0);
    expect(await first.operate("git.push", dest, push)).toMatchObject({ error: { code: "publish-refused" } });
    expect(await first.operate("git.fetch", dest, {})).toMatchObject({ error: { code: "github-unavailable" } });
    expect(confirmed).toEqual([push.project]);
    expect(plane.github.map(i => [i.use, i.project])).toEqual([["push", push.project], ["fetch", push.project]]);
  }, 180_000);

it("runs the shared turns over authenticated sockets with a signed test directory", async () => {
  const dir = tempDir();
  const firstId = randomUUID(), otherId = randomUUID();
  const devices = [firstId, firstId, otherId].map(accountId => ({ accountId, key: generateDeviceKey().signer }));
  const repo = tempDir();
  onTestFinished(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", repo]);
  const h = await startHarness(dir, { device: {}, sharedTurns: true, async directory(deps) {
    new HostRepositories(deps.db, { profileRoot: dir, desktopRoots: [] }).approve("web", repo);
    const plane = await enroll(deps.db, { ...deps.identity, hostKey: deps.signer.publicKey },
      devices.map(({ accountId, key }) => ({ accountId, controllerKey: key.publicKey })));
    const directory = HostDirectory.open(deps)!;
    const question = directory.question();
    const reply = await askDirectoryAt(plane.origin)(question.signed, AbortSignal.timeout(5_000));
    expect(directory.take(reply, question)).toMatchObject({ ok: true, fresh: true });
    return directory;
  } });
  const clients: Client[] = [];
  onTestFinished(async () => {
    await Promise.all(clients.map(client => client.close()));
    await h.transport.stop();
    h.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const audience = { hostId: HOST, profileId: PROFILE, hostKey: h.hostSigner!.publicKey };
  const start = h.port.startTurn.bind(h.port);
  h.port.startTurn = async input => {
    if (!await start(input)) return false;
    h.port.permission(input.turnId);
    return true;
  };
  const answer = h.port.answer.bind(h.port);
  h.port.answer = async input => {
    const pending = h.port.open.get(input.providerRequestId);
    if (!pending || !await answer(input)) return false;
    h.port.finish(pending.turnId);
    return true;
  };

  const connected = await Promise.all(devices.map(async ({ accountId, key }): Promise<Device> => {
    const { controllerId } = h.controllers.register({ deviceKey: key.publicKey, displayName: "Desktop", repositories: { web: permissions } });
    const client = await Client.connect(h.socketPath);
    clients.push(client);
    const intro: RemoteIntroduction = { type: "introduce", protocol: REMOTE_PROTOCOL, mode: "admit", versions: [...REMOTE_DEVICE_KEY_VERSIONS], nonce: newRemoteNonce() };
    client.send(intro);
    const challenge = await client.waitFor(frame => frame.type === "challenge");
    const signed = signRemoteAdmission(nodeRemoteCrypto, key, intro, challenge, audience, controllerId);
    if (!signed.ok) throw new Error(signed.reason);
    client.send(signed.hello);
    const welcome = await client.waitFor(frame => frame.type === "welcome");
    const verified = verifyRemoteWelcome(nodeRemoteCrypto, audience, signed.transcript, controllerId, welcome);
    if (!verified.ok) throw new Error(verified.reason);
    const { principal } = verified;
    result(await client.call("read", { request: { principal, operation: "session.capabilities", params: { announce: ["authority", "agent-sessions"] } } }));
    result(await client.call("resume", {}));
    return {
      accountId,
      read: (name, destination) => client.call("read", { request: { principal, operation: name, destination } }),
      operate: (name, destination, params) => client.call("operate", operation(principal, name, destination, params)),
      answer: ask => client.call("answer", answerRequest(principal, ask)),
      events: () => client.events().map(frame => frame.event),
    };
  }));
  await journey({ hostId: HOST, first: connected[0]!, second: connected[1]!, other: connected[2]!, agentId: "fixture", });
  expect(h.port.answers.length).toBeGreaterThan(0);
  expect(h.port.cancels).toHaveLength(3);
});
