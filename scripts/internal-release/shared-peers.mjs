import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, vi } from "vitest";
import { generateDeviceKey } from "../../apps/desktop/src/engine/host/device-keys";
import * as identity from "../../apps/desktop/electron/remote-hosts/controller-identity";
import { RemoteHostController } from "../../apps/desktop/electron/remote-hosts/controller";
import { DevControllerRelay } from "../../apps/desktop/electron/remote-hosts/controller-relay";
import { controllerResources } from "../../apps/desktop/electron/remote-hosts/direct-controller";
import { RemoteHostsService } from "../../apps/desktop/electron/remote-hosts/service";
import { fixtureSealing } from "../../apps/desktop/electron/remote-hosts/__tests__/controller-fixtures";
import { permissions, result } from "../../apps/desktop/electron/remote-hosts/__tests__/shared-host-cases";

const limit = { timeout: 45_000, interval: 200 };
const caller = { contents: 1, document: 1, appWindow: true };

// The simulated Mac peers have no Keychain or POSIX directory fsync on a Windows guest.
export function portablePeers(roots) {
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

export async function pairedDevice(root, accountId, relay, admin, approvals, preparation) {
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
  await admin("approve", { pairingId: offer.pairingId, code, repositories: { web: permissions }, preparation });
  const paired = await pairing;
  if (!paired.ok) throw Error("Pairing failed");
  const { hostId, controllerKey, hostKey } = paired.host;
  controller.shutdown();
  return {
    accountId, controllerKey, hostKey, controllerId: paired.host.controllerId, grantEpoch: paired.host.grant.grantEpoch,
    async connect(onEvent) {
      controller = make();
      const session = randomUUID();
      app = new RemoteHostsService({ controller: () => controller, identity: () => ({ account: accountId, session }),
        authorizer: { entitled: () => true }, emit: (_, event) => { events.push(event); onEvent?.(event); } });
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
