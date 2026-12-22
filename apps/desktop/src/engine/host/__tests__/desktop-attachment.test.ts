import type Database from "better-sqlite3";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostControllers } from "../controllers";
import { DesktopAttachment } from "../desktop-attachment";
import { generateDeviceKey } from "../device-keys";
import { openHostStateDb } from "../host-db";
import { HostPairings } from "../pairing";
import { onWindows } from "./profile-fixtures";

const HOST = "00000000-0000-4000-8000-000000000001";
const PROFILE = "00000000-0000-4000-8000-000000000002";
const OWNER = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000a2";
const ALL = ["read", "edit", "create-workspace", "commit-local", "push-publish", "run-agent", "terminal"];
const cleanup: Array<() => void> = [];
afterEach(() => { for (const step of cleanup.splice(0).reverse()) step(); });

function setup(options: { enrolled?: string; repositories?: string[] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zattach-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const db: Database.Database = openHostStateDb(path.join(root, "host.db"), { bootId: "00000000-0000-4000-8000-000000000009" });
  cleanup.push(() => db.close());
  const approved = new Set(options.repositories ?? ["web", "api"]);
  const missing = new Set<string>();
  const connected = new Set<string>();
  const repositories = {
    approvedIds: () => [...approved].sort(),
    list: () => [...approved].sort().map(repositoryId => ({
      repositoryId, root: "/r/" + repositoryId, retired: false, state: missing.has(repositoryId) ? "unavailable" as const : "approved" as const,
    })),
  };
  const start = () => {
    const controllers = new HostControllers(db, { hostId: HOST, profileId: PROFILE }, {
      repositoryActive: id => approved.has(id) && !missing.has(id), derived: id => attachment.derived(id),
    });
    const pairings = new HostPairings({ controllers, hostKey: generateDeviceKey().signer.publicKey });
    const attachment: DesktopAttachment = new DesktopAttachment({ root, controllers, repositories, pairings, enrolled: options.enrolled, connected: id => connected.has(id) });
    const request = (account = OWNER, confirm = true) => {
      const controllerKey = generateDeviceKey().signer.publicKey;
      const opened = pairings.open({ controllerKey, controllerName: "Desktop", comparisonCode: () => "ABC123" }, () => undefined);
      if (!opened.ok) throw new Error(opened.reason);
      if (confirm) pairings.confirm(opened.pairingId);
      return { pairingId: opened.pairingId, controllerKey, account };
    };
    const attached = (account = OWNER) => {
      const input = request(account);
      const result = attachment.attach(input);
      if (!result.ok) throw new Error(result.reason);
      return { ...result, input };
    };
    const live = () => controllers.list().filter(grant => grant.revokedAt === undefined).map(grant => grant.controllerId);
    return { controllers, pairings, attachment, request, attached, live };
  };
  return { root, db, approved, missing, connected, start, ...start() };
}

const device = (repositories: Record<string, "read"[]> = { web: ["read"] }) =>
  ({ deviceKey: generateDeviceKey().signer.publicKey, displayName: "Phone", repositories });

describe.skipIf(onWindows)("desktop attachment", () => {
  it("gives this computer's app every approved repository without a typed code, beside devices paired before it", () => {
    const { attachment, controllers, attached, live } = setup();
    const phone = controllers.register(device());
    expect(attachment.standing(OWNER)).toBe("ready");
    const first = attached();
    expect(controllers.grant(first.controllerId)).toMatchObject({ epoch: 1, repositories: { web: ALL, api: ALL } });
    expect(controllers.grant(phone.controllerId)).toMatchObject({ epoch: 1, repositories: { web: ["read"] } });
    expect(live()).toHaveLength(2);
  });

  it("answers a repeated request for the same device with the same grant", () => {
    const { attachment, attached, live } = setup();
    const { input, ...first } = attached();
    expect(attachment.attach(input)).toEqual(first);
    expect(live()).toEqual([first.controllerId]);
  });

  it("belongs to the account the host is enrolled to, or else to the first one that attached", () => {
    const enrolled = setup({ enrolled: OTHER });
    const refused = enrolled.request(OWNER);
    expect(enrolled.attachment.standing(OWNER)).toBe("code-required");
    expect(enrolled.attachment.attach(refused)).toEqual({ ok: false, reason: "code-required" });
    // The refusal leaves the request waiting for its code.
    expect(enrolled.pairings.pending()).toMatchObject([{ pairingId: refused.pairingId, state: "confirmed" }]);
    enrolled.pairings.refuse(refused.pairingId);
    enrolled.attached(OTHER);

    const unknown = setup();
    unknown.attached(OWNER);
    expect(unknown.attachment.attach(unknown.request(OTHER))).toEqual({ ok: false, reason: "code-required" });
    unknown.pairings.close();
    const restarted = unknown.start();
    expect(restarted.attachment.standing(OTHER)).toBe("code-required");
    expect(restarted.attachment.standing(OWNER)).toBe("ready");
  });

  it("lets a reinstalled app of the same account take over, and ends the grant it replaces", () => {
    const { controllers, start, ...before } = setup();
    const first = before.attached();
    const changed: string[] = [];
    const again = start();
    again.controllers.onChange(id => changed.push(id));
    const second = again.attached();
    expect(again.live()).toEqual([second.controllerId]);
    expect(controllers.record(first.controllerId)?.revokedAt).toBeDefined();
    expect(changed).toEqual([first.controllerId]);
    expect(again.attachment.derived(first.controllerId)).toBeUndefined();
  });

  it("never attaches again on its own once the owner revoked it", () => {
    const { attachment, controllers, attached, request, start, live } = setup();
    const { controllerId, input } = attached();
    controllers.revoke(controllerId);
    expect(attachment.standing(OWNER)).toBe("code-required");
    expect(attachment.attach(input)).toEqual({ ok: false, reason: "code-required" });
    expect(attachment.attach(request())).toEqual({ ok: false, reason: "code-required" });
    expect(start().attachment.standing(OWNER)).toBe("code-required");
    expect(live()).toEqual([]);
  });

  it("approves only the request it was asked about", () => {
    const { attachment, pairings, request, live } = setup();
    const waiting = request();
    const key = generateDeviceKey().signer.publicKey;
    expect(attachment.attach({ ...waiting, controllerKey: key })).toEqual({ ok: false, reason: "unknown" });
    expect(attachment.attach({ ...waiting, pairingId: "00000000-0000-4000-8000-0000000000ff" })).toEqual({ ok: false, reason: "unknown" });
    pairings.refuse(waiting.pairingId);
    const early = request(OWNER, false);
    expect(attachment.attach(early)).toEqual({ ok: false, reason: "not-confirmed" });
    expect(live()).toEqual([]);
    pairings.confirm(early.pairingId);
    expect(attachment.attach(early).ok).toBe(true);
  });

  it("follows repositories approved and retired later under the same epoch", () => {
    const { approved, attachment, controllers, attached } = setup({ repositories: [] });
    expect(attachment.standing(OWNER)).toBe("no-repositories");
    approved.add("web");
    const { controllerId } = attached();
    const changed: string[] = [];
    controllers.onChange(id => changed.push(id));
    approved.add("api");
    expect(controllers.grant(controllerId)).toMatchObject({ epoch: 1, repositories: { web: ALL, api: ALL } });
    expect(controllers.list()[0]).toMatchObject({ repositories: { api: ALL } });
    approved.delete("api");
    expect(controllers.grant(controllerId)?.repositories).toEqual({ web: ALL });
    expect(changed).toEqual([]);
    controllers.revoke(controllerId);
    expect(attachment.derived(controllerId)).toBeUndefined();
  });

  it("attaches with the folders it can use, and waits while none can be", () => {
    const { missing, attachment, controllers, attached } = setup();
    for (const id of ["web", "api"]) missing.add(id);
    expect(attachment.standing(OWNER)).toBe("no-repositories");
    missing.delete("web");
    const { controllerId } = attached();
    // The missing one is part of its access again as soon as its folder is back.
    expect(controllers.grant(controllerId)?.repositories).toEqual({ web: ALL, api: ALL });
  });

  it("never takes over from an app that is connected", () => {
    const { attachment, connected, attached, request, pairings, live } = setup();
    const first = attached();
    connected.add(first.controllerId);
    expect(attachment.standing(OWNER)).toBe("in-use");
    const next = request();
    expect(attachment.attach(next)).toEqual({ ok: false, reason: "in-use" });
    expect(attachment.attach(first.input).ok).toBe(true);
    expect(live()).toEqual([first.controllerId]);
    connected.clear();
    expect(attachment.attach(next).ok).toBe(true);
    expect(pairings.pending()).toEqual([]);
  });

  it("follows a later enrollment over the account recorded before it", () => {
    const host = setup();
    const first = host.attached(OWNER);
    host.pairings.close();
    const controllers = new HostControllers(host.db, { hostId: HOST, profileId: PROFILE });
    const enrolled = new DesktopAttachment({
      root: host.root, controllers, repositories: { approvedIds: () => ["web"], list: () => [] }, pairings: null, enrolled: OTHER,
    });
    expect(enrolled.standing(OWNER)).toBe("code-required");
    expect(enrolled.standing(OTHER)).toBe("no-repositories");
    // A revocation of someone else's app says nothing about this account's.
    controllers.revoke(first.controllerId);
    expect(enrolled.standing(OTHER)).toBe("no-repositories");
  });

  it("recovers from a crash on either side of the registration", () => {
    const { root, start, ...before } = setup();
    const first = before.attached();
    const file = path.join(root, "desktop-attachment");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    const key = generateDeviceKey().signer.publicKey;
    // Before it: the app being replaced still holds the attachment.
    fs.writeFileSync(file, JSON.stringify({ ...saved, controllerKey: key, previousKey: saved.controllerKey }), { mode: 0o600 });
    const interrupted = start();
    expect(interrupted.attachment.derived(first.controllerId)).toBeDefined();
    // After it: the new app does, though its answer was lost.
    const second = interrupted.controllers.register({ ...device(), deviceKey: key, replaces: first.controllerId });
    const committed = start();
    expect(committed.attachment.attach({ pairingId: PROFILE, controllerKey: key, account: OWNER }))
      .toMatchObject({ ok: true, controllerId: second.controllerId });
    expect(committed.live()).toEqual([second.controllerId]);
  });

  it("changes nothing when the registration fails, and refuses an unreadable record", () => {
    const { root, controllers, attachment, attached, request, start } = setup();
    const first = attached();
    const register = controllers.register.bind(controllers);
    controllers.register = () => { throw new Error("disk full"); };
    const next = request();
    expect(attachment.attach(next)).toMatchObject({ ok: false, reason: "invalid-grant" });
    controllers.register = register;
    expect(attachment.derived(first.controllerId)).toBeDefined();
    fs.writeFileSync(path.join(root, "desktop-attachment"), "{", { mode: 0o600 });
    expect(start().attachment.standing(OWNER)).toBe("code-required");
  });
});
