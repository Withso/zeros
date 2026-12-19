import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { randomToken } from "@zeros/protocol/relay/credentials";
import { bundle, config } from "../../../../../apps/relay/test/staging-worker";
import { localRuntime } from "../../../../../apps/relay/test/workerd";
import { provision, rehearsal } from "../../../../../apps/relay/test/staging-run";
import { generateDeviceKey } from "../../../src/engine/host/device-keys";
import { HOST, startHarness, tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { RelayIngress } from "../../../src/engine/transport/relay-ingress";
import { RemoteHostController } from "../controller";
import { DevControllerRelay } from "../controller-relay";
import { registerDevRoom, RelayConnector } from "../relay-connector";
import { relayEndpoint, relayHeaders } from "../relay-target";
import { testController } from "./controller-fixtures";

it("pairs and re-admits through a staging Worker with separate keys for each Mac", async () => {
  const hostKey = generateDeviceKey().signer;
  const controllerKey = generateDeviceKey().signer;
  const run = { ...provision("free"), participants: { host: hostKey.publicKey, controller: controllerKey.publicKey } };
  const worker = await bundle(run);
  const settings = config(run, true);
  const runtime = localRuntime(worker.dir, readFileSync(join(worker.dir, settings.main), "utf8"), settings.vars);
  onTestFinished(async () => { await runtime.dispose(); worker.dispose(); });
  const { origin } = await runtime.ready;
  const stage = rehearsal(origin, run);
  const roomKey = generateDeviceKey().signer;
  const slot = await stage.reserveFor(0, roomKey.publicKey);
  const { roomId } = slot;
  const device = generateDeviceKey().signer;
  const token = randomToken(32);
  const dir = tempDir("zst-");
  let ingress!: RelayIngress;
  const h = await startHarness(dir, { clock: { now: Date.now() }, device: { signer: device, relay(db, controllers) {
    return ingress = new RelayIngress({ enabled: true, token, roomId, db, controllers, environment: "staging",
      roomKey: roomKey.publicKey, invitationKey: randomBytes(32) });
  } } });
  const stop = new AbortController();
  const connection: { run?: RelayConnector } = {};
  onTestFinished(async () => {
    stop.abort();
    await connection.run?.ended;
    await h.transport.stop();
    h.pairings?.close();
    h.db.close();
    rmSync(dir, { recursive: true, force: true });
    expect((await slot.remove()).status).toBe(204);
  });
  const options = { enabled: true, roomId, token, slot: slot.slot, runtimeDir: h.runtimeDir, roomKey,
    staging: { origin, signer: hostKey }, signal: stop.signal };
  await expect(registerDevRoom({ ...options, staging: { origin, signer: controllerKey } }, slot.ticket)).rejects.toThrow();
  await registerDevRoom(options, slot.ticket);
  connection.run = await RelayConnector.connect(options);
  const invitation = await ingress.authority.invite(await ingress.publish());
  const open = () => { throw new Error("unexpected SSH"); };
  const c = await testController(open);
  const relay = new DevControllerRelay({ enabled: true, staging: { origin, signer: controllerKey },
    keys: c.keys, store: c.store, sealing: c.sealing });
  const client = new RemoteHostController({ ...c, open, relay });
  onTestFinished(() => { client.shutdown(); rmSync(c.dir, { recursive: true, force: true }); });
  const local = new DevControllerRelay({ enabled: true, port: Number(new URL(origin).port),
    keys: c.keys, store: c.store, sealing: c.sealing });
  const request = { invitation, source: "copied-text" as const, controllerName: "Controller", label: "Mac" };
  let code = "";
  expect(await local.invitations.start({ ...request, confirmCode: async () => { code = "unexpected"; return false; } }))
    .toMatchObject({ ok: false, reason: "invalid-invitation" });
  expect(code).toBe("");
  const paired = client.pairRelay({ ...request,
    confirmCode: async view => { code = view.code; return true; } });
  await expect.poll(() => ingress.authority.review()).toMatchObject({ confirmed: true });
  const offer = ingress.authority.review();
  if (offer?.state !== "connected") throw new Error("no offer");
  ingress.authority.approve(offer.pairingId, code, { repositories: { web: ["read"] } });
  expect((await paired).ok).toBe(true);
  expect(c.store.get(HOST)?.carriers.relay?.environment).toBe("staging");
  const connected = await client.connect(HOST);
  if (!connected.ok) throw new Error("admission failed");
  expect((await connected.session.read("workspace.list")).ok).toBe(true);
}, 30000);

it("requires an explicit, unambiguous staging destination even with a signer", () => {
  const signer = generateDeviceKey().signer;
  const origin = "https://zeros-relay-staging.example.workers.dev";
  expect(relayEndpoint({ staging: { origin, signer } })).toEqual({ origin, environment: "staging" });
  expect(relayEndpoint({ port: 12345 }).environment).toBe("dev");
  expect(() => relayEndpoint({ port: 12345, staging: { origin, signer } })).toThrow();
  for (const invalid of [origin + ".invalid", origin + "?token=x", "http://localhost:9000", "http://127.0.0.1:0",
    origin.replace("https:", "http:"), origin.replace("-staging", "-production")]) {
    expect(() => relayEndpoint({ staging: { origin: invalid, signer } })).toThrow();
    expect(() => relayEndpoint({ account: { origin: invalid } })).toThrow();
  }
  for (const valid of [origin, "http://127.0.0.1:9000"])
    expect(relayEndpoint({ account: { origin: valid } })).toEqual({ origin: valid, environment: "staging" });
  expect(relayHeaders({ account: { origin } }, "/host", { Authorization: "Bearer x" })).toEqual({ Authorization: "Bearer x" });
  for (const mixed of [{ account: { origin }, port: 12345 }, { account: { origin }, staging: { origin, signer } }])
    expect(() => relayEndpoint(mixed)).toThrow();
});
