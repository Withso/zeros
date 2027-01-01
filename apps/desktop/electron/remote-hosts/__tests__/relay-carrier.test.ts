import { expect, it, onTestFinished, vi } from "vitest";
import { randomToken } from "@zeros/protocol/relay/credentials";
import type { Pass } from "@zeros/protocol/relay/passes";
import { generateDeviceKey } from "../../../src/engine/host/device-keys";
import { principalOf } from "../../../src/engine/host/controllers";
import {
  FULL, answerRequest, operation, repoDestination, workspaceDestination,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { inspect } from "../../../../../apps/relay/test/client";
import { RelayPump, RELAY_SPLIT_RATE_SHARE } from "../../../src/engine/transport/relay-wire";
import { openDevRelay } from "../relay-carrier";
import { relayFixture as fixture } from "./relay-fixture";

it("pairs on local workerd, switches to direct SSH admission and back with the same cursor, receipts and grant", async () => {
  const { h, cert, authority, open, direct } = await fixture();
  const invitation = await authority.invite(cert);
  const pair = await open(invitation.pass);
  const owner = await pair.authenticate({
    mode: "pair", invitationId: invitation.invitationId, secret: invitation.secret, controllerName: "Dev Mac",
  });
  const confirm = owner.confirm(await pair.take());
  pair.send(confirm.frame);
  await expect.poll(() => authority.review()).toMatchObject({ confirmed: true });
  authority.approve(confirm.frame.pairingId, confirm.code, { repositories: { web: FULL } });
  const verdict = owner.verify(await pair.take());
  if (verdict.type !== "pair-verdict") throw new Error("pairing refused");
  await pair.link.ended;
  const { controllerId } = verdict;
  const principal = principalOf(h.controllers.grant(controllerId)!);
  const admit = async (pass: Pass) => {
    const connection = await open(pass);
    const proof = await connection.authenticate({ mode: "admit", controllerId });
    const welcome = proof.verify(await connection.take());
    if (welcome.type !== "welcome") throw new Error("admission refused");
    connection.link.admit();
    return { ...connection, proof, welcome };
  };
  const a = await admit(verdict.session);
  a.send({ id: "sync", type: "snapshot" });
  const snapshot = await a.take("bulk") as { result: { result: { cursor: unknown } } };
  const cursor = snapshot.result.result.cursor;
  const create = operation(principal, "workspace.create", repoDestination("web"), {});
  a.send({ type: "operate", id: "create", ...create });
  const created = await a.take("bulk") as { result: { result: { workspaceId: string } } };
  const { workspaceId } = created.result.result;
  a.link.close();
  const ssh = await direct(controllerId);
  expect(await ssh.call("operate", create)).toMatchObject({ ok: true, replayed: true, result: { workspaceId } });
  expect(h.port.workspaces.size).toBe(1);
  const destination = workspaceDestination(workspaceId);
  const chatId = "88fc28d0-d7ea-4e2c-b4e7-6e52592bead5";
  expect(await ssh.call("operate", operation(principal, "chats.upsert", destination, { chat: { chatId } }))).toMatchObject({ ok: true });
  const prompt = operation(principal, "AGENT_PROMPT", destination, { chatId, prompt: "fixture" });
  const started = await ssh.call("operate", prompt);
  const { turnId } = started.result as { turnId: string };
  h.port.text(turnId, "from a direct session");
  await ssh.close();
  const b = await admit(a.welcome.session);
  b.send({ type: "resume", id: "resume", cursor, bootId: h.bootId });
  expect(await b.take("bulk")).toMatchObject({ type: "event", event: { text: "from a direct session" } });
  expect(await b.take("bulk")).toMatchObject({ type: "result", result: { ok: true, result: { replayed: 1 } } });
  b.send({ type: "operate", id: "again", ...prompt });
  expect(await b.take("bulk")).toMatchObject({ result: { ok: true, replayed: true, result: { turnId } } });
  expect(h.port.starts).toBe(1);
  h.port.permission(turnId);
  expect(await b.take()).toEqual({ type: "prompt-pending" });
  const permission = await b.take("bulk") as { event: Parameters<typeof answerRequest>[1] };
  expect(permission.event.kind).toBe("permission");
  b.send({ type: "answer", id: "deny", ...answerRequest(principal, permission.event, "deny") });
  expect(await b.take()).toMatchObject({ id: "deny", result: { ok: true } });
  expect(h.port.answers).toMatchObject([{ response: { decision: "deny" } }]);
  b.send({ type: "operate", id: "stop", ...operation(principal, "AGENT_CANCEL", destination, { chatId, turnId }) });
  expect(await b.take()).toMatchObject({ result: { ok: true } });
  expect(h.port.cancels).toEqual([turnId]);
  expect(await b.take("bulk")).toMatchObject({ type: "event", event: { kind: "done" } });
  h.controllers.revoke(controllerId);
  expect(b.proof.verify(await b.take())).toMatchObject({ type: "access-ended", reason: "revoked" });
  await b.link.ended;
}, 20_000);

it("does not challenge v3 on the relay, and keeps SSH working after connector loss", async () => {
  const { authority, open, cert, connector, direct, h, device } = await fixture();
  const invitation = await authority.invite(cert);
  const a = await open(invitation.pass);
  a.send({ type: "introduce", protocol: "zeros.remote", mode: "pair", nonce: randomToken(32), versions: [3] });
  await a.link.ended;
  expect(a.messages).toEqual([]);
  expect(authority.review()).toBeUndefined();
  connector.stop();
  await connector.ended;
  const grant = h.controllers.register({ deviceKey: device.publicKey, displayName: "Mac", repositories: { web: FULL } });
  const ssh = await direct(grant.controllerId);
  expect(await ssh.call("snapshot", {})).toMatchObject({ ok: true });
  await ssh.close();
});

it("refuses an invalid pin and a disabled or suspended controller before a tunnel starts", async () => {
  const { authority, cert, opts } = await fixture();
  const target = opts((await authority.invite(cert)).pass);
  for (const change of [
    { enabled: false }, { mayAct: () => false }, { signal: AbortSignal.abort() }, { port: 99999 },
    { pin: { ...target.pin, hostKey: generateDeviceKey().signer.publicKey } },
  ]) {
    await expect(openDevRelay({ ...target, ...change }, () => undefined)).rejects.toThrow();
  }
});

it("cuts off an existing relay session synchronously on removal without touching the SSH grant", async () => {
  const { authority, open, h, device, direct } = await fixture();
  const grant = h.controllers.register({ deviceKey: device.publicKey, displayName: "Mac", repositories: { web: FULL } });
  const { session } = await authority.issueFor(grant, () => true);
  const ssh = await direct(grant.controllerId);
  const connection = await open(session);
  const proof = await connection.authenticate({ mode: "admit", controllerId: grant.controllerId });
  expect(proof.verify(await connection.take())).toMatchObject({ type: "welcome" });
  connection.link.admit();
  expect(h.transport.connected(grant.controllerId)).toBe(2);
  authority.removeCarrier(grant.controllerId);
  expect(h.transport.connected(grant.controllerId)).toBe(1);
  expect(await ssh.call("snapshot", {})).toMatchObject({ ok: true });
  expect(h.controllers.grant(grant.controllerId)).toEqual(grant);
  await connection.link.ended;
  await ssh.close();
});

it("keeps stale and offline room evidence separate from a signed end of access", async () => {
  const { authority, cert, open, opts, h, device } = await fixture();
  const grant = h.controllers.register({ deviceKey: device.publicKey, displayName: "Mac", repositories: { web: FULL } });
  const active = await open((await authority.issueFor(grant, () => true)).session);
  const input = opts((await authority.issueFor(grant, () => true)).session);
  const room = await inspect(cert.roomId);
  await room.impair("stale");
  await expect(openDevRelay(input, () => undefined)).rejects.toMatchObject({
    evidence: { kind: "relay-notice", code: "host-stale" },
  });
  expect(await active.link.ended).toEqual({ kind: "relay-notice", code: "host-stale" });
  await expect(openDevRelay(input, () => undefined)).rejects.toMatchObject({
    evidence: { kind: "relay-notice", code: "host-offline" },
  });
  expect(h.controllers.grant(grant.controllerId)).toEqual(grant);
});

it("paces both ends at the split share on an older Relay, reads a used daily allowance as quota-daily, and keeps the host connected", async () => {
  const { mf, start } = await import("../../../../../apps/relay/test/harness");
  await mf.dispose();
  await start("1", "dev", { TEST_PREVIOUS_FEATURES: "1" });
  onTestFinished(async () => { await mf.dispose(); await start(); });
  const shares = vi.spyOn(RelayPump.prototype, "setShare");
  const { authority, cert, open, h, device } = await fixture();
  // The host's connector reported the room's split rates to the engine before any device connected.
  expect(shares.mock.calls).toEqual([[RELAY_SPLIT_RATE_SHARE]]);
  const grant = h.controllers.register({ deviceKey: device.publicKey, displayName: "Mac", repositories: { web: FULL } });
  const active = await open((await authority.issueFor(grant, () => true)).session);
  expect(shares.mock.calls).toEqual([[RELAY_SPLIT_RATE_SHARE], [RELAY_SPLIT_RATE_SHARE]]);
  const room = await inspect(cert.roomId);
  await room.impair("daily");
  active.send({ type: "introduce" });
  expect(await active.link.ended).toEqual({ kind: "relay-notice", code: "quota-daily", resetIn: expect.any(Number) });
  await room.impair("rollover");
  const next = await open((await authority.issueFor(grant, () => true)).session);
  expect(next.link.closed).toBe(false);
  shares.mockRestore();
});

it("says in the app's log that it ended a line on which too much waited", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {}); onTestFinished(() => { warn.mockRestore(); });
  const { cert, authority, open, pin } = await fixture(), { pass } = await authority.invite(cert), line = await open(pass);
  for (let i = 0; i <= 2048; i++) line.send({ type: "nothing", i });
  await line.link.ended;
  expect(warn.mock.calls.flat()).toEqual([`[remote-hosts] connection ended here computer=${pin.hostId.slice(0, 8)} reason=relay-carrier detail=too-much-waiting`]);
});

it("keeps 32 authenticated devices working and tells the next app the computer is full", async () => {
  const { mf, start } = await import("../../../../../apps/relay/test/harness");
  await mf.dispose();
  await start();
  const shares = vi.spyOn(RelayPump.prototype, "setShare");
  onTestFinished(() => { shares.mockRestore(); });
  const { authority, open, h } = await fixture();
  const active: Awaited<ReturnType<typeof open>>[] = [];
  const devices = [];
  for (let number = 1; number <= 33; number++) {
    const signer = generateDeviceKey().signer;
    const grant = h.controllers.register({ deviceKey: signer.publicKey, displayName: "Device " + number, repositories: { web: FULL } });
    const { session } = await authority.issueFor(grant, () => true);
    devices.push({ session, signer, controllerId: grant.controllerId });
  }
  // All the devices have their passes before the outage. The room allows sixteen handshakes at a time.
  for (let start = 0; start < devices.length; start += 16) {
    await Promise.all(devices.slice(start, start + 16).map(async ({ session, signer, controllerId }) => {
      const connection = await open(session, signer);
      const proof = await connection.authenticate({ mode: "admit", controllerId });
      if (start === 32) {
        expect(await connection.link.ended).toEqual({ kind: "relay-notice", code: "full" });
        return;
      }
      const response = await Promise.race([connection.take("control", 10_000), connection.link.ended]);
      expect(proof.verify(response)).toMatchObject({ type: "welcome" });
      connection.link.admit();
      active.push(connection);
    }));
  }
  expect(shares).toHaveBeenCalledWith(RELAY_SPLIT_RATE_SHARE, 32);
  expect(shares).not.toHaveBeenCalledWith(RELAY_SPLIT_RATE_SHARE, 33);
  for (const device of active) device.send({ id: "sync", type: "snapshot" });
  await Promise.all(active.map(async device => {
    expect(await device.take("bulk")).toMatchObject({ id: "sync" });
    expect(device.link.closed).toBe(false);
  }));
}, 45_000);
