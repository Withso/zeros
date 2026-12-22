import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { canonicalRemoteJson, REMOTE_PROTOCOL, type RemoteDestination } from "@zeros/protocol/remote-host";
import { REMOTE_DIRECTORY_CONTEXTS, RemoteDirectorySchema, RemoteSignedTextSchema, type RemoteDirectory } from "@zeros/protocol/remote-directory";
import { REMOTE_DEVICE_KEY_VERSIONS, signRemoteAdmission, verifyRemoteWelcome, type RemoteIntroduction } from "@zeros/protocol/remote-pairing";
import { generateDeviceKey, newRemoteNonce, nodeRemoteCrypto } from "../../../src/engine/host/device-keys";
import { answerRequest, Client, FULL, HOST, operation, PROFILE, startHarness, tempDir, type Harness } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import type { HostAccessDirectory } from "../../../src/engine/host/workspace-access";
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
  share(workspaceId: string, shared: boolean): Promise<void>;
  agentId: string;
  prepareAgent?(): Promise<void>;
};

function result<T>(reply: RemoteCallResult): T {
  if (!reply.ok) throw new Error("Host refused request: " + reply.reason);
  return reply.result as T;
}

async function journey({ hostId, first, second, other, share, agentId, prepareAgent }: World) {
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
  await share(workspaceId, true);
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
    await expect.poll(() => !!ask(), { timeout: 45_000 }).toBe(true);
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
  expect(next.text).toBe(promptFor(index === 0 ? "deny" : "cancel"));
  let revokedTurn = next.turnId!;
  if (index === 1) {
    const pending = await permission(second, revokedTurn);
    expect(result(await second.answer(pending))).toMatchObject({ answered: true });
    await expect.poll(() => first.events().some(event => event.kind === "done" && event.turnId === revokedTurn), { timeout: 45_000 }).toBe(true);
    const last = await send(other, promptFor("revoke"));
    if (last.state !== "started") throw new Error("Expected another turn");
    revokedTurn = last.turnId;
  }
  const pending = await permission(other, revokedTurn);
  await share(workspaceId, false);
  await expect.poll(() => first.events().some(event => event.kind === "done" &&
    event.turnId === revokedTurn && event.stopReason === "cancelled"), { timeout: 10_000 }).toBe(true);
  expect((await other.answer(pending)).ok).toBe(false);
  expect(await visible(other)).toEqual([privateId]);
  expect(await other.read("workspace.get", dest)).toMatchObject({ ok: false, reason: "unknown-workspace" });
}

it.runIf(process.platform === "linux" && process.env.ZEROS_TEST_SHARED_HOST === "1")(
  "shares one installed host between two accounts and three paired devices", async () => {
    const host = await installedDirectHost({ localModel: true });
    onTestFinished(async () => {
      try { host.cli("host", "stop"); await host.host.exit; } finally { host.cleanup(); }
    });
    const status = await callHostAdmin(host.profile, { op: "status" }) as { status: { hostId: string; profileId: string } };
    const { hostId, profileId } = status.status;
    const caller = { contents: 1, document: 1, appWindow: true };
    async function device(accountId: string): Promise<Device> {
      const resources = controllerResources(join(host.staging, randomUUID()), accountId, fixtureSealing());
      const controller = new RemoteHostController({ ...resources, localOwner: undefined, openLocal: () => openHostAt(host.profile) });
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
      const approved = await callHostAdmin(host.profile, { op: "pairing.approve", pairingId: pending.pairingId, repositories: { web: GRANT } });
      expect(approved.ok).toBe(true);
      await expect.poll(() => progress().some(step => step.step === "approved"), { timeout: 15_000 }).toBe(true);
      result(await app.connect(caller, hostId));
      return {
        accountId,
        read: (name, dest) => app.read(caller, hostId, name, dest, {}),
        operate: (name, dest, params) => app.operate(caller, hostId, name, dest, params),
        answer: ask => {
          const target = { destination: { hostId, workspaceId: ask.workspaceId }, kind: ask.kind,
            requestId: ask.requestId, turnId: ask.turnId, resolverEpoch: ask.resolverEpoch };
          return app.answer(caller, hostId, target, { decision: "allow" });
        },
        events: () => events.flatMap(event => event.kind === "event" ? [event.event] : []) as RemoteHostEvent[],
      };
    }
    const first = await device(randomUUID()), second = await device(first.accountId), other = await device(randomUUID());
    await journey({ hostId, first, second, other, agentId: "opencode",
      async prepareAgent() {
        const archive = process.env.ZEROS_TEST_OPENCODE_ARCHIVE;
        const source = archive ? { archive } : process.env.ZEROS_TEST_INSTALLED_OPENCODE;
        if (!source) throw new Error("Provide the pinned OpenCode archive or executable for the loopback model");
        const model = await installOpenCode(host, source);
        onTestFinished(model.close);
      },
      async share(workspaceId, shared) {
        const destination = { kind: "workspace" as const, hostId, workspaceId };
        const { sharing } = result<{ sharing: { revision: number } }>(await first.read("workspace.access", destination));
        result(await first.operate("workspace.share", destination, {
          expectedRevision: sharing.revision, visibility: shared ? "shared" : "private", accounts: shared ? [other.accountId] : [],
        }));
      },
    });
  }, 180_000);

it("runs the shared turns over authenticated sockets with a signed test directory", async () => {
  const dir = tempDir();
  const issuer = generateDeviceKey().signer;
  const projectId = randomUUID();
  const shares = new Map<string, string[]>();
  const creators = new Map<string, string>();
  const firstId = randomUUID(), otherId = randomUUID();
  const devices = [firstId, firstId, otherId].map(accountId => ({ accountId, key: generateDeviceKey().signer }));
  const accounts = new Map<string, RemoteDirectory["members"][number]>();
  const access: HostAccessDirectory = {
    machine: { kind: "organization", id: randomUUID() },
    member(controllerId, repositoryId) {
      const key = h.controllers.deviceKey(controllerId);
      const member = key ? accounts.get(key) : undefined;
      const project = member?.projects.find(entry => entry.projectId === projectId);
      if (repositoryId !== "web" || !member || !project) return;
      return { accountId: member.accountId, projectId, epoch: 1, otherWorkspaces: project.otherWorkspaces,
        trustedMachine: member.trusted, capabilities: project.capabilities };
    },
    creatorAccount: controllerId => creators.get(controllerId),
    sharing(binding) {
      const ownerId = creators.get(h.bindings.creator(binding) ?? "");
      if (!ownerId) return;
      const shared = shares.get(binding.workspaceId);
      return shared ? { projectId, ownerId, visibility: "shared", accounts: shared } : { projectId, ownerId, visibility: "private" };
    },
  };
  const h: Harness = await startHarness(dir, { access, device: {}, sharedTurns: true });
  const clients: Client[] = [];
  onTestFinished(async () => {
    await Promise.all(clients.map(client => client.close()));
    await h.transport.stop();
    h.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const audience = { hostId: HOST, profileId: PROFILE, hostKey: h.hostSigner!.publicKey };
  const directory = { format: 1, audience, revision: 1, nonce: newRemoteNonce(), issuedAt: Date.now(), maxAgeMs: 86_400_000,
    machine: { machineId: access.machine.id, ownerId: randomUUID(), kind: "organization", trustedPeople: true, offlineHistory: "prohibited" },
    projects: [{ projectId, name: "Project" }],
    members: [firstId, otherId].map(accountId => ({ accountId, name: "Participant", role: "member", trusted: true, fullTerminal: false,
      git: null, projects: [{ projectId, revision: 1, capabilities: FULL, otherWorkspaces: true, workspaceLimit: null }],
      devices: devices.filter(d => d.accountId === accountId).map(d => d.key.publicKey) })) };
  const bytes = (payload: string) => Buffer.from(REMOTE_DIRECTORY_CONTEXTS.directory + "\0" + payload);
  const payload = canonicalRemoteJson(directory);
  const signed = RemoteSignedTextSchema.parse({
    payload, keyId: randomBytes(12).toString("base64url"), signature: issuer.sign(bytes(payload)),
  });
  expect(nodeRemoteCrypto.verify(issuer.publicKey, bytes(payload + " "), signed.signature)).toBe(false);
  if (!nodeRemoteCrypto.verify(issuer.publicKey, bytes(signed.payload), signed.signature)) throw new Error("Directory signature refused");
  const verifiedDirectory = RemoteDirectorySchema.parse(JSON.parse(signed.payload));
  expect(verifiedDirectory.audience).toEqual(audience);
  for (const member of verifiedDirectory.members) for (const key of member.devices) accounts.set(key, member);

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
    const { controllerId } = h.controllers.register({ deviceKey: key.publicKey, displayName: "Desktop", repositories: { web: FULL } });
    creators.set(controllerId, accounts.get(key.publicKey)!.accountId);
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
    result(await client.call("resume", {}));
    return {
      accountId,
      read: (name, destination) => client.call("read", { request: { principal, operation: name, destination } }),
      operate: (name, destination, params) => client.call("operate", operation(principal, name, destination, params)),
      answer: ask => client.call("answer", answerRequest(principal, ask)),
      events: () => client.events().map(frame => frame.event),
    };
  }));
  await journey({ hostId: HOST, first: connected[0]!, second: connected[1]!, other: connected[2]!, agentId: "fixture",
    async share(workspaceId, shared) {
      const binding = h.bindings.get(workspaceId)!;
      expect(access.sharing(binding)?.ownerId).toBe(firstId);
      if (shared) shares.set(workspaceId, [otherId]);
      else shares.delete(workspaceId);
      await h.adapter.endTurnsWithoutAccess();
    },
  });
  expect(h.port.answers.length).toBeGreaterThan(0);
  expect(h.port.cancels).toHaveLength(2);
});
