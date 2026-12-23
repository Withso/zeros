import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testHostKey } from "./ssh-keys";
import type { RemoteEventCursor } from "@zeros/protocol/remote-host";
import { generateDeviceKey } from "../../../src/engine/host/device-keys";
import {
  FULL, HOST, repoDestination, startHarness, tempDir, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { remoteHostStateBlocksExecution } from "../connection-state";
import type { RemoteHostSession } from "../controller";
import { readPrivateFile } from "../controller-identity";
import { openSshCarrier, readSshHostPin, recordSshHostPin } from "../ssh-carrier";
import { replayingSsh } from "./fake-ssh";
import {
  fixtureSealing, hostReceipt, pairWithHarness, SSH, SSH_PIN, profileText, restartHarness, socketCarrier, testController, waitingOnly, type DropGate,
} from "./controller-fixtures";

const harnesses: Harness[] = [];
const sessions: RemoteHostSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const h of harnesses.splice(0)) {
    await h.transport.stop();
    h.pairings?.close();
    h.db.close();
  }
});

async function deviceHarness(dir = tempDir()) {
  const h = await startHarness(dir, { device: {} });
  harnesses.push(h);
  return h;
}

function track(session: RemoteHostSession) {
  sessions.push(session);
  return session;
}

async function connected(c: Awaited<ReturnType<typeof testController>>, hostId = HOST, onEvent?: (event: unknown, cursor: RemoteEventCursor) => void) {
  const outcome = await c.controller.connect(hostId, onEvent ? { onEvent } : {});
  if (!outcome.ok) throw new Error(`connect failed: ${JSON.stringify(outcome.reading)}`);
  return track(outcome.session);
}

/** Creates a workspace and a chat, then starts a turn. */
async function startTurn(session: RemoteHostSession) {
  const created = await session.operate("workspace.create", repoDestination("web"), {});
  if (!created.ok) throw new Error(`create refused: ${created.reason}`);
  const workspaceId = (created.result as { workspaceId: string }).workspaceId;
  const chatId = randomUUID();
  expect((await session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } })).ok).toBe(true);
  const started = await session.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" });
  if (!started.ok) throw new Error(`prompt refused: ${started.reason}`);
  return { workspaceId, chatId, turnId: (started.result as { turnId: string }).turnId };
}

const textsOf = (events: unknown[]) => events.filter(event => (event as { kind?: string }).kind === "text")
  .map(event => (event as { text: string }).text);

describe("the controller client: pairing and admission", () => {
  it("pairs with the owner's approval, records only the host's identity and grant, and is admitted with its device key", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    const host = await pairWithHarness(h, c, { web: FULL });
    expect(host).toMatchObject({ hostId: HOST, hostKey: h.hostSigner!.publicKey, grant: { grantEpoch: 1, repositories: { web: FULL } } });
    expect(c.store.list()).toEqual([host]);
    expect(h.controllers.deviceKey(host.controllerId)).toBe(host.controllerKey);

    const session = await connected(c);
    expect(session.mode).toBe("resynced");
    expect(session.principal.controllerId).toBe(host.controllerId);
    expect(c.controller.status(HOST)).toEqual({ paired: true, connected: true, reading: null });
    const { workspaceId } = await startTurn(session);
    // Nothing from the host is kept in the controller profile.
    expect(profileText(c.dir)).not.toContain(workspaceId);
    expect(profileText(c.dir)).not.toContain("fix it");
    session.close();
    expect(await session.ended).toEqual({ state: "unreachable", cause: "disconnected" });
  });

  it("cancels on the controller when the owner does not confirm the code, and records nothing", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    const outcome = await c.controller.pair({
      ssh: { user: "owner", host: "studio.local", port: 22, identityFile: "/Users/owner/.ssh/id.pub" },
      sshPin: testHostKey(),
      controllerName: "Studio Mac",
      confirmCode: async () => false,
    });
    expect(outcome).toEqual({ ok: false, reason: "cancelled" });
    expect(c.store.list()).toEqual([]);
    expect(fs.readdirSync(c.profile.pins)).toEqual([]);
    expect(h.controllers.list()).toEqual([]);
    expect(c.controller.status(HOST)).toEqual({ paired: false, connected: false, reading: { state: "not-set-up" } });
    expect((await c.controller.connect(HOST)).ok).toBe(false);
  });

  it("isolates two controllers: separate keys and profiles, its own events only, and no reach into the other's workspace", async () => {
    const h = await deviceHarness();
    const a = await testController(socketCarrier(() => h.socketPath));
    const b = await testController(socketCarrier(() => h.socketPath));
    const hostA = await pairWithHarness(h, a, { web: FULL });
    const hostB = await pairWithHarness(h, b, { docs: ["read", "create-workspace", "run-agent"] });
    expect(hostA.controllerId).not.toBe(hostB.controllerId);
    expect(hostA.controllerKey).not.toBe(hostB.controllerKey);

    const seenA: unknown[] = [];
    const seenB: unknown[] = [];
    const sa = await connected(a, HOST, event => seenA.push(event));
    const sb = await connected(b, HOST, event => seenB.push(event));
    const turn = await startTurn(sa);
    h.port.text(turn.turnId, "only for a");
    await vi.waitFor(() => expect(textsOf(seenA)).toEqual(["only for a"]));
    // A round trip on B's connection: anything the host sent B before answering it has arrived.
    expect((await sb.pending()).ok).toBe(true);
    expect(seenB).toEqual([]);
    // A's workspace is in a repository B holds nothing in, and B never saw it: refused before anything is sent.
    const refused = await sb.operate("AGENT_PROMPT", workspaceDestination(turn.workspaceId), { chatId: turn.chatId, prompt: "x" });
    expect(refused).toEqual({ ok: false, reason: "unknown-workspace" });
    expect(h.port.starts).toBe(1);
    expect(b.controller.uncertainSends(HOST)).toEqual([]);

    // The other way round: B's own turn reaches B only.
    const created = await sb.operate("workspace.create", repoDestination("docs"), {});
    const docsWorkspace = (created.result as { workspaceId: string }).workspaceId;
    const chatId = randomUUID();
    expect((await sb.operate("chats.upsert", workspaceDestination(docsWorkspace), { chat: { chatId } })).ok).toBe(true);
    const started = await sb.operate("AGENT_PROMPT", workspaceDestination(docsWorkspace), { chatId, prompt: "docs" });
    h.port.text((started.result as { turnId: string }).turnId, "only for b");
    await vi.waitFor(() => expect(textsOf(seenB)).toEqual(["only for b"]));
    expect((await sa.pending()).ok).toBe(true);
    expect(textsOf(seenA)).toEqual(["only for a"]);
    expect(readPrivateFile(a.profile.hosts)).not.toContain(hostB.controllerId);
    expect(readPrivateFile(b.profile.hosts)).not.toContain(hostA.controllerId);
  });
});

describe("the controller client: reconnection", () => {
  it("replays missed events on the same host boot, and resyncs from a snapshot after a host restart or a controller restart", async () => {
    let h = await deviceHarness();
    const signer = h.hostSigner!;
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL });
    const seenFirst: unknown[] = [];
    const first = await connected(c, HOST, event => seenFirst.push(event));
    const turn = await startTurn(first);
    h.port.text(turn.turnId, "before");
    await vi.waitFor(() => expect(textsOf(seenFirst)).toEqual(["before"]));
    first.close();
    await first.ended;

    // Events while the controller is away wait in the host's stream for this run.
    h.port.text(turn.turnId, "while away");
    const seenSecond: unknown[] = [];
    const second = await connected(c, HOST, event => seenSecond.push(event));
    expect(second.mode).toBe("replayed");
    expect(second.replayed).toBeGreaterThanOrEqual(1);
    // Replayed before the session is handed out: only what this controller missed, nothing it already had.
    expect(textsOf(seenSecond)).toEqual(["while away"]);
    expect(textsOf(seenFirst)).toEqual(["before"]);
    second.close();
    await second.ended;

    // A new host boot: the old cursor names other events, so the controller resyncs.
    harnesses.splice(harnesses.indexOf(h), 1);
    h = await restartHarness(h, signer);
    harnesses.push(h);
    const third = await connected(c);
    expect(third.mode).toBe("resynced");
    const snapshot = third.snapshot as { workspaces: Array<{ workspaceId: string }> };
    expect(snapshot.workspaces.map(workspace => workspace.workspaceId)).toEqual([turn.workspaceId]);
    third.close();
    await third.ended;
  });

  it("a restarted controller with the same keychain keeps its key, has no cursor and resyncs from a snapshot", async () => {
    const h = await deviceHarness();
    const sealing = fixtureSealing();
    const c = await testController(socketCarrier(() => h.socketPath), { sealing });
    await pairWithHarness(h, c, { web: FULL });
    const first = await connected(c);
    await startTurn(first);
    first.close();
    await first.ended;
    const again = await testController(socketCarrier(() => h.socketPath), { dir: c.dir, sealing });
    expect(again.store.get(HOST)?.controllerKey).toBe(c.store.get(HOST)?.controllerKey);
    const session = await connected(again);
    expect(session.mode).toBe("resynced");
  });
});

describe("the controller client: uncertain sends", () => {
  it("resolves a send whose result was lost through the read-only status lookup, without running it again", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const hold = h.port.holdCreates();
    let lost: Awaited<ReturnType<RemoteHostSession["operate"]>>;
    try {
      const sent = session.operate("workspace.create", repoDestination("web"), {});
      // The host is creating: the request reached it.
      await hold.entered;
      // The connection drops while the host is still creating.
      session.close();
      lost = await sent;
      expect(lost).toMatchObject({ ok: false, reason: "uncertain" });
      expect(c.controller.uncertainSends(HOST)).toEqual([{ operationId: lost.operationId, operation: "workspace.create", status: "sent", sentAt: expect.any(Number) }]);
    } finally {
      hold.release();
    }
    await vi.waitFor(() => expect(hostReceipt(h, lost.operationId!)?.state).toBe("succeeded"));
    expect(h.port.workspaces.size).toBe(1);

    const back = await connected(c);
    // Retrying is only for a send the host never recorded.
    expect(await back.retry(lost.operationId!)).toEqual({ ok: false, reason: "not-unconfirmed" });
    const status = await back.statusOf(lost.operationId!);
    expect(status).toMatchObject({ ok: true, result: { state: "succeeded", result: { workspaceId: expect.any(String) } } });
    expect(h.port.workspaces.size).toBe(1);
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
  });

  it("retries an unconfirmed send under its original id, once", async () => {
    const h = await deviceHarness();
    const gate: DropGate = { dropNext: false };
    const c = await testController(socketCarrier(() => h.socketPath, gate));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    gate.dropNext = true;
    const lost = await waitingOnly(session, 400, () => session.operate("workspace.create", repoDestination("web"), {}));
    expect(lost).toMatchObject({ ok: false, reason: "uncertain" });
    expect(h.port.workspaces.size).toBe(0);
    expect(await session.statusOf(lost.operationId!)).toEqual({ ok: true, result: { state: "unconfirmed", operationId: lost.operationId } });
    const retried = await session.retry(lost.operationId!);
    expect(retried).toMatchObject({ ok: true, operationId: lost.operationId });
    expect(h.port.workspaces.size).toBe(1);
    // Settled: nothing left to retry.
    expect(await session.retry(lost.operationId!)).toEqual({ ok: false, reason: "unknown-operation" });
    expect(h.port.workspaces.size).toBe(1);
  });
});

describe("the controller client: states that need the owner", () => {
  it("a changed host device key blocks admission, signs nothing, and clears only by pairing again", async () => {
    let h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL });
    harnesses.splice(harnesses.indexOf(h), 1);
    h = await restartHarness(h, generateDeviceKey().signer);
    harnesses.push(h);
    const signatures = c.keys.signatures;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await c.controller.connect(HOST);
      expect(outcome).toEqual({ ok: false, reading: { state: "device-key-changed", cause: "device-key-changed" } });
    }
    expect(c.keys.signatures).toBe(signatures);
    expect(remoteHostStateBlocksExecution(c.controller.status(HOST).reading!.state)).toBe(true);
    expect(c.store.get(HOST)?.hostKey).not.toBe(h.hostSigner!.publicKey);

    // Only the owner's explicit forget and a new pairing clear it.
    c.controller.forget(HOST);
    expect(fs.readdirSync(c.profile.pins)).toEqual([]);
    expect(fs.readdirSync(c.profile.keys)).toEqual([]);
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    expect(session.host.hostKey).toBe(h.hostSigner!.publicKey);
  });

  it("refuses a run whose SSH key differs from the one confirmed at pairing before anything launches, as Verify SSH key again", async () => {
    const h = await deviceHarness();
    const carrier = socketCarrier(() => h.socketPath);
    const c = await testController(carrier);
    const host = await pairWithHarness(h, c, { web: FULL });
    // The pin file is replaced behind the controller's back by a complete, valid Ed25519 host key.
    fs.rmSync(`${c.profile.pins}/${host.pairingAlias}.pin`);
    const replacement = testHostKey();
    expect(replacement.algorithm).toBe("ssh-ed25519");
    expect(recordSshHostPin(c.profile.pins, host.pairingAlias, replacement)).toBe("recorded");
    const signatures = c.keys.signatures;
    const launched = carrier.launched;
    expect(await c.controller.connect(HOST)).toEqual({ ok: false, reading: { state: "verify-ssh-key", cause: "ssh-host-key-pin-mismatch" } });
    expect(c.keys.signatures).toBe(signatures);
    expect(carrier.launched).toBe(launched);

    fs.rmSync(`${c.profile.pins}/${host.pairingAlias}.pin`);
    expect(await c.controller.connect(HOST)).toEqual({ ok: false, reading: { state: "verify-ssh-key", cause: "ssh-host-key-missing" } });
    // Connecting never records a pin.
    expect(fs.readdirSync(c.profile.pins)).toEqual([]);
  });

  it("ends a live session on a signed revocation or grant change, refuses work after it, and reports each state", async () => {
    const h = await deviceHarness();
    const a = await testController(socketCarrier(() => h.socketPath));
    const b = await testController(socketCarrier(() => h.socketPath));
    const hostA = await pairWithHarness(h, a, { web: FULL });
    const hostB = await pairWithHarness(h, b, { web: FULL });
    const sa = await connected(a);
    const sb = await connected(b);

    h.controllers.regrant(hostB.controllerId, { repositories: { web: ["read"] } });
    expect(await sb.ended).toEqual({ state: "permissions-changed" });
    expect(await sb.operate("workspace.create", repoDestination("web"), {})).toEqual({ ok: false, reason: "not-connected" });
    // Admitted again under the current grant, which the controller records.
    const sb2 = await connected(b);
    expect(sb2.grant.repositories).toEqual({ web: ["read"] });
    expect(b.store.get(HOST)?.grant.repositories).toEqual({ web: ["read"] });

    h.controllers.revoke(hostA.controllerId);
    expect(await sa.ended).toEqual({ state: "access-revoked" });
    expect(await a.controller.connect(HOST)).toEqual({ ok: false, reading: { state: "access-revoked" } });
    expect(remoteHostStateBlocksExecution(a.controller.status(HOST).reading!.state)).toBe(true);
  });

  it("reports an expired grant as Access expired", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL }, h.clock.now + 60_000);
    h.clock.now += 120_000;
    expect(await c.controller.connect(HOST)).toEqual({ ok: false, reading: { state: "access-expired" } });
  });

  it("reports OpenSSH's own evidence as its state and signs nothing: a changed SSH key blocks, a refused key does not", async () => {
    const cases = [
      ["Host key for zeros-paired has changed and you have requested strict checking.\nHost key verification failed.\n", "ssh-key-changed", true],
      ["owner@studio.local: Permission denied (publickey).\n", "ssh-access-denied", false],
    ] as const;
    for (const [stderr, state, blocks] of cases) {
      const dir = tempDir("zrs-");
      fs.mkdirSync(path.join(dir, "ssh"));
      const fake = replayingSsh(path.join(dir, "ssh"), stderr, 255);
      const c = await testController(target => openSshCarrier(target, { sshPath: fake.path, agentSocket: null, sessionDirectory: os.tmpdir() }), { dir: path.join(dir, "c") });
      const alias = `zeros-${randomUUID()}`;
      const key = await c.keys.create(alias);
      c.store.add({
        hostId: HOST, profileId: "00000000-0000-4000-8000-000000000002", hostKey: generateDeviceKey().signer.publicKey,
        controllerId: randomUUID(), controllerKey: key.publicKey, pairingAlias: alias, label: SSH.host,
        carrier: "ssh", carriers: { ssh: { ...SSH, sshPin: SSH_PIN } },
        grant: { grantEpoch: 1, repositories: { web: ["read"] } }, pairedAt: 1, lastSeen: null,
      });
      recordSshHostPin(c.profile.pins, alias, SSH_PIN);
      expect(await c.controller.connect(HOST)).toEqual({ ok: false, reading: { state } });
      expect(fake.argv()).not.toBeNull();
      expect(c.keys.signatures).toBe(0);
      expect(remoteHostStateBlocksExecution(c.controller.status(HOST).reading!.state)).toBe(blocks);
      // The pin is never touched by what a connection reports.
      expect(readSshHostPin(c.profile.pins, alias)).toEqual({ kind: "pinned", pin: SSH_PIN });
    }
  });

  it("reports an unknown host as Not set up without running anything", async () => {
    const carrier = socketCarrier(() => "/nonexistent");
    const c = await testController(carrier);
    expect(await c.controller.connect(HOST)).toEqual({ ok: false, reading: { state: "not-set-up" } });
    expect(carrier.opened).toBe(0);
  });
});
