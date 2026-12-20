// A session's read of its controller's Relay recovery pass: negotiated as
// `relay-recovery` only where the host's Relay listener issues them, and
// answered only for the session's own principal.
import * as fs from "node:fs";
import { afterEach, expect, it } from "vitest";
import { REMOTE_PROTOCOL, type RemotePrincipal } from "@zeros/protocol/remote-host";
import {
  signRemoteAdmission, verifyRemoteWelcome, type RemoteChallenge, type RemoteDeviceSigner, type RemoteIntroduction,
} from "@zeros/protocol/remote-pairing";
import { generateDeviceKey, newRemoteNonce, nodeRemoteCrypto as crypto } from "../../host/device-keys";
import type { ControllerListener } from "../remote-host";
import { Client, FULL, HOST, PROFILE, startHarness, tempDir, type Harness } from "./remote-host-fixtures";

const harnesses: Harness[] = [];
const clients: Client[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const h of harnesses.splice(0)) {
    await h.transport.stop();
    h.db.close();
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const PASS = { roomId: "A".repeat(22), passId: "B".repeat(22), scope: "recovery", exp: 1, epoch: 1, signature: "C".repeat(86) };

/** A device host whose Relay listener answers recovery reads with `answer`, or issues none. */
async function host(answer?: (principal: RemotePrincipal, current: () => boolean, held?: string) => Promise<unknown>) {
  const dir = tempDir();
  dirs.push(dir);
  const asked: { principal: RemotePrincipal; held?: string }[] = [];
  const listener = (): ControllerListener => ({
    listen: async () => {},
    offer: async () => { throw new Error("unused"); },
    stop: async () => {},
    ...(answer ? { recoveryPass: (principal: RemotePrincipal, current: () => boolean, held?: string) => {
      asked.push(held === undefined ? { principal } : { principal, held });
      return answer(principal, current, held);
    } } : {}),
  });
  const h = await startHarness(dir, { device: { relay: () => listener() } });
  harnesses.push(h);
  return { h, asked };
}

async function admit(h: Harness, key: RemoteDeviceSigner = generateDeviceKey().signer) {
  const { controllerId } = h.controllers.register({ repositories: { web: FULL }, deviceKey: key.publicKey, displayName: "Laptop" });
  const client = await Client.connect(h.socketPath);
  clients.push(client);
  const intro: RemoteIntroduction = { type: "introduce", protocol: REMOTE_PROTOCOL, mode: "admit", versions: [2], nonce: newRemoteNonce() };
  client.send(intro);
  const challenge = await client.waitFor(frame => frame.type === "challenge") as unknown as RemoteChallenge;
  const pin = { hostId: HOST, profileId: PROFILE, hostKey: h.hostSigner!.publicKey };
  const signed = signRemoteAdmission(crypto, key, intro, challenge, pin, controllerId);
  if (!signed.ok) throw new Error(signed.reason);
  client.send(signed.hello);
  const welcome = verifyRemoteWelcome(crypto, pin, signed.transcript, controllerId, await client.waitFor(frame => frame.type === "welcome"));
  if (!welcome.ok) throw new Error(welcome.reason);
  return { client, principal: welcome.principal };
}

const announce = (principal: RemotePrincipal, names: string[]) =>
  ({ request: { principal, operation: "session.capabilities", params: { announce: names } } });
const recovery = (principal: RemotePrincipal, params: unknown = {}) =>
  ({ request: { principal, operation: "relay.recoveryPass", params } });

it("negotiates relay-recovery only where the Relay listener issues recovery passes, and hands one to its own principal", async () => {
  const { h, asked } = await host(async (_, current, held) => held ? { current: true } : { pass: { ...PASS, live: current() } });
  const { client, principal } = await admit(h);
  // Asked before negotiating, nothing reaches the listener.
  expect(await client.call("read", recovery(principal))).toEqual({ ok: false, reason: "not-available" });
  expect(await client.call("read", announce(principal, ["relay-recovery", "agent-sessions"])))
    .toEqual({ ok: true, result: { accepted: ["agent-sessions", "relay-recovery"] } });
  expect(await client.call("read", recovery(principal))).toEqual({ ok: true, result: { pass: { ...PASS, live: true } } });
  // The pass it holds goes to the listener, which answers for it.
  expect(await client.call("read", recovery(principal, { held: PASS.passId }))).toEqual({ ok: true, result: { current: true } });
  expect(asked).toEqual([{ principal }, { principal, held: PASS.passId }]);
  // Another principal, or params, are refused before the listener; the session stays.
  expect(await client.call("read", recovery({ ...principal, grantEpoch: principal.grantEpoch + 1 })))
    .toEqual({ ok: false, reason: "identity-changed" });
  for (const params of [{ renew: true }, { held: "x" }, { held: PASS.passId, extra: 1 }])
    expect(await client.call("read", recovery(principal, params)), JSON.stringify(params)).toEqual({ ok: false, reason: "invalid-request" });
  expect(await client.call("read", { request: { ...recovery(principal).request, destination: { kind: "repository", hostId: HOST, repositoryId: "web" } } }))
    .toEqual({ ok: false, reason: "invalid-request" });
  expect(asked).toHaveLength(2);
  expect(client.closed).toBe(false);
});

it("answers not-available when the listener issues none, fails, or the session's grant changed meanwhile", async () => {
  const bare = await host();
  const plain = await admit(bare.h);
  expect(await plain.client.call("read", announce(plain.principal, ["relay-recovery"]))).toEqual({ ok: true, result: { accepted: [] } });
  expect(await plain.client.call("read", recovery(plain.principal))).toEqual({ ok: false, reason: "not-available" });

  let fail = true;
  const failing = await host(async principal => {
    if (fail) throw new Error("relay-connector-offline");
    // The owner changes the grant while the pass is issued: the session no longer stands, so nothing is handed back.
    failing.h.controllers.regrant(principal.controllerId, { repositories: { web: ["read"] } });
    return { pass: PASS };
  });
  const session = await admit(failing.h);
  expect(await session.client.call("read", announce(session.principal, ["relay-recovery"]))).toEqual({ ok: true, result: { accepted: ["relay-recovery"] } });
  expect(await session.client.call("read", recovery(session.principal))).toEqual({ ok: false, reason: "not-available" });
  fail = false;
  const changed = await Promise.race([session.client.call("read", recovery(session.principal)), session.client.done.then(() => "closed")]);
  expect(changed).toBe("closed");
  expect(session.client.frames.at(-1)).toMatchObject({ type: "access-ended", reason: "grant-changed" });
  expect(JSON.stringify(session.client.frames)).not.toContain(PASS.passId);
});
