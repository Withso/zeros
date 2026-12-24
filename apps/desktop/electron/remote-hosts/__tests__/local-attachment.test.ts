// This computer's app attaching to a real in-process host: the service keeps
// it attached, and the host decides. Signed packages are covered by
// installed-local.test.ts.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callHostAdmin, watchDeviceConsent, type HostAdminOp } from "../../../src/engine/host/admin-channel";
import { runHostCli } from "../../../src/engine/host/cli";
import { cleanUpHostProcesses, provisioned, tempDir } from "../../../src/engine/host/__tests__/host-process-fixtures";
import { onWindows } from "../../../src/engine/host/__tests__/profile-fixtures";
import type { RemoteCapability, RemoteDestination } from "@zeros/protocol/remote-host";
import { RemoteHostController, type RemoteCallResult, type RemoteHostPrompt } from "../controller";
import { controllerResources } from "../direct-controller";
import { RemoteHostsEntitlements } from "../entitlement";
import { localDevicesAt, localHostOwner } from "../local-attachment";
import { openHostAt } from "../local-carrier";
import { RemoteHostsService, type RemoteHostsCaller, type RemoteHostsServiceDeps } from "../service";
import { fixtureSealing } from "./controller-fixtures";
import { startServedHost } from "./journey";

const caller: RemoteHostsCaller = { contents: 1, document: 1, appWindow: true };
const cleanups: Array<() => unknown> = [];
beforeEach(() => { vi.stubEnv("ZEROS_HOST_DEVICE_ADMISSION", "1"); });
afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
  await cleanUpHostProcesses();
  vi.unstubAllEnvs();
});

async function setup() {
  const host = provisioned();
  const homes = tempDir("zla-");
  const sealing = fixtureSealing();
  const state = { profile: host.profile, found: true };
  let served: Awaited<ReturnType<typeof startServedHost>> | undefined;
  const start = async () => { served = await startServedHost(state.profile); };
  const stop = async () => { await served?.end(); served = undefined; };
  cleanups.push(stop);
  await start();
  const profileId = () => served?.status.profileId ?? null;
  const scan = vi.fn(async () => ({ ok: false as const, reason: "unreachable" }));
  const dial = vi.fn(() => ({ ok: false as const, evidence: { kind: "ssh-unreachable" as const, cause: "test" } }));
  const open = (name: string, options: { account?: string; offline?: boolean; consent?: RemoteHostsServiceDeps["consent"] } = {}) => {
    const account = options.account ?? "owner";
    const controller = new RemoteHostController({
      ...controllerResources(path.join(homes, name), account, sealing), open: dial as never,
      discoverLocalProfile: () => state.found ? profileId() : null,
      openLocal: id => id === profileId() ? openHostAt(state.profile) : null,
      localOwner: localHostOwner(id => id === profileId() ? state.profile : null),
    });
    const identity = { account, session: randomUUID() };
    const authorizer = new RemoteHostsEntitlements({
      api: () => "https://example.invalid",
      lookup: async () => { if (options.offline) throw new Error("offline"); return { accountId: account, staffRole: "developer" }; },
    });
    const service = new RemoteHostsService({ consent: options.consent, controller: () => controller, authorizer, identity: () => identity, emit: () => {}, scanSshHost: scan as never,
      setupName: () => "studio" });
    const close = () => service.contentsEnded(caller.contents);
    cleanups.push(close);
    const shown = () => service.hosts(caller).hosts;
    return {
      service, controller, close, shown,
      enable: async () => { await authorizer.ensure(identity); return service.setEnabled(caller, true); },
      connected: () => expect.poll(() => shown().find(row => row.connected)?.hostId, { timeout: 10_000 }).toBe(host.identity.hostId),
      settled: () => (service as unknown as { local: { done: Promise<void> } }).local.done,
    };
  };
  const admin = async (op: HostAdminOp) => {
    const result = await callHostAdmin(state.profile, op);
    if (!result.ok) throw new Error(result.reason);
    return result;
  };
  const live = async () => ((await admin({ op: "grants.list" })) as { grants: { controllerId: string; revokedAt?: number; repositories: object }[] })
    .grants.filter(grant => grant.revokedAt === undefined && Object.values(grant.repositories).flat().includes("terminal"));
  /** Another device, paired with a typed code: the owner chooses what it may do. */
  const device = async (name: string, repositories: Record<string, RemoteCapability[]>) => {
    const controller = new RemoteHostController({ ...controllerResources(path.join(homes, name), name, sealing), openLocal: () => openHostAt(state.profile) });
    cleanups.push(() => controller.shutdown());
    const paired = await controller.pair({ carrier: "local", profileId: profileId()!, controllerName: name, confirmCode: async () => true, onWaiting: view => {
      void (async () => {
        for (;;) {
          const { pairings } = await admin({ op: "pairing.pending" }) as { pairings: { pairingId: string; controllerKey: string; state: string }[] };
          const mine = pairings.find(entry => entry.controllerKey === view.controllerKey && entry.state === "confirmed");
          if (mine) return admin({ op: "pairing.approve", pairingId: mine.pairingId, repositories });
        }
      })();
    } });
    if (!paired.ok) throw new Error(paired.reason);
    const connection = await controller.connect(paired.host.hostId, { announce: ["agent-sessions", "grant-updates"] });
    if (!connection.ok) throw new Error(connection.reading.state);
    return connection.session;
  };
  return { ...host, homes, state, start, stop, open, device, admin, live, scan, dial };
}

describe.skipIf(onWindows)("this computer's app and its host", () => {
  it("lists only other paired devices for this Mac’s owner and asks on that desktop before allowing access", async () => {
    const h = await setup();
    let unlocked = true;
    const questions: string[] = [];
    const ready = vi.fn();
    const app = h.open("owner", { consent: {
      unlocked: () => unlocked,
      devices: localDevicesAt(() => h.profile),
      watch: async (identity, signal, ask) => {
        await watchDeviceConsent(h.profile, identity, signal, ask);
        ready();
      },
      present: (_, event) => { if (event.request) questions.push(event.id); },
    } });
    await app.enable();
    await app.connected();
    await vi.waitFor(() => expect(ready).toHaveBeenCalled());
    await h.device("Tablet", { web: ["read"] });
    const list = () => app.service.localDevices(caller);
    const rows = await list();
    expect(rows).toEqual([{ key: expect.any(String), name: "Tablet", fullTerminal: false, canAllowFullTerminal: false, untrackedFiles: false }]);
    const key = rows[0]!.key;
    const desktop = app.controller.paired()[0]!;
    await expect(h.admin({ op: "grants.list", desktop: { controllerId: desktop.controllerId, account: "someone else" } })).rejects.toThrow();
    expect(await app.service.localDevices({ ...caller, document: 2 })).toEqual([]);
    const change = (allowed: boolean) => app.service.localDevices(caller, { key, consent: "untracked-files", allowed });
    unlocked = false;
    expect(await list()).toEqual([]);
    expect(await change(true)).toEqual([]);
    unlocked = true;
    const first = change(true);
    await vi.waitFor(() => expect(questions).toHaveLength(1));
    expect(app.service.answerConsent(caller, questions[0]!, false)).toBe(true);
    expect(await first).toEqual(rows);
    const second = change(true);
    await vi.waitFor(() => expect(questions).toHaveLength(2));
    expect(app.service.answerConsent(caller, questions[1]!, true)).toBe(true);
    expect(await second).toMatchObject([{ untrackedFiles: true }]);
    expect(await change(false)).toEqual(rows);
    expect(questions).toHaveLength(2);
    const lost = change(true);
    await vi.waitFor(() => expect(questions).toHaveLength(3));
    app.close();
    expect(await lost).toEqual([]);
    expect(JSON.stringify(await h.admin({ op: "grants.list" }))).not.toContain("untrackedFiles");
  });

  it("opens a grant question only for the attached document and never retries a lost answer at the terminal", async () => {
    const h = await setup();
    let unlocked = true;
    const questions: string[] = [];
    const ready = vi.fn();
    const app = h.open("owner", { consent: {
      unlocked: () => unlocked,
      watch: async (identity, signal, ask) => {
        await watchDeviceConsent(h.profile, identity, signal, ask);
        ready();
      },
      present: (owner, event) => {
        expect(owner.contents).toBe(caller.contents);
        if (event.request) questions.push(event.id);
      },
    } });
    await app.enable();
    await app.connected();
    await h.device("Tablet", { web: ["read"] });
    const rows = await h.admin({ op: "grants.list" });
    if (!("grants" in rows)) throw new Error("no devices");
    const id = rows.grants.find(row => row.deviceName === "Tablet")!.controllerId;
    const prompt = vi.fn(async () => "no");
    const ask = () => runHostCli(["grants", "untracked-files", "allow", id, "--profile", h.profile],
      { platform: "darwin", prompt, io: { out() {}, err() {} } });
    await vi.waitFor(() => expect(ready).toHaveBeenCalled());
    unlocked = false;
    expect(await ask()).not.toBe(0);
    expect(prompt).toHaveBeenCalledOnce();
    unlocked = true;
    const allow = ask();
    await vi.waitFor(() => expect(questions).toHaveLength(1));
    expect(app.service.answerConsent({ ...caller, document: 2 }, questions[0]!, true)).toBe(false);
    expect(app.service.answerConsent(caller, randomUUID(), true)).toBe(false);
    expect(app.service.answerConsent(caller, questions[0]!, true)).toBe(true);
    expect(await allow).toBe(0);
    expect(await h.admin({ op: "grants.list" })).toMatchObject({ grants: expect.arrayContaining([expect.objectContaining({ controllerId: id, untrackedFiles: true })]) });
    await h.admin({ op: "grants.untracked-files", controllerId: id, allowed: false });
    const lost = ask();
    await vi.waitFor(() => expect(questions).toHaveLength(2));
    app.close();
    expect(await lost).not.toBe(0);
    expect(app.service.answerConsent(caller, questions[1]!, true)).toBe(false);
    expect(prompt).toHaveBeenCalledOnce();
    expect(JSON.stringify(await h.admin({ op: "grants.list" }))).not.toContain("untrackedFiles");
  });

  it("attaches while one approved folder is missing, and opens the others", async () => {
    const h = await setup();
    const gone = path.join(h.t, "gone");
    execFileSync("git", ["clone", "-q", h.repo, gone]);
    await h.admin({ op: "repositories.approve", repositoryId: "gone", root: gone });
    fs.renameSync(gone, gone + "-moved");
    const app = h.open("app");
    expect(await app.enable()).toEqual({ enabled: true });
    await app.connected();
    expect(await app.service.operate(caller, h.identity.hostId, "workspace.create", { kind: "repository", hostId: h.identity.hostId, repositoryId: "web" }, {}))
      .toMatchObject({ ok: true });
  });

  it("leaves a connected app alone, and lets each app back in once the other is closed", async () => {
    const h = await setup();
    const one = h.open("one");
    await one.enable();
    await one.connected();
    const [first] = await h.live();
    const two = h.open("two");
    await two.enable();
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(two.shown()).toEqual([]);
    expect(one.shown()[0]?.connected).toBe(true);
    expect(await h.live()).toEqual([first]);
    one.close();
    await two.connected();
    expect(await h.live()).toHaveLength(1);
    two.close();
    const again = h.open("one");
    await again.enable();
    await again.connected();
    expect(await h.live()).toHaveLength(1);
  }, 40_000);

  it("leaves an approval waiting for the app that started the agent, though that app is closed", async () => {
    const h = await setup();
    const { hostId } = h.identity;
    const one = h.open("one");
    await one.enable();
    await one.connected();
    const created = await one.service.operate(caller, hostId, "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
    const { workspaceId } = created.result as { workspaceId: string };
    const dest = { kind: "workspace" as const, hostId, workspaceId };
    const chatId = randomUUID();
    expect(await one.service.operate(caller, hostId, "chats.upsert", dest, { chat: { chatId } })).toMatchObject({ ok: true });
    const started = await one.service.operate(caller, hostId, "AGENT_PROMPT", dest, { chatId, prompt: "go" });
    expect(started).toMatchObject({ ok: true });
    const waiting = async (app: typeof one) => ((await app.service.pending(caller, hostId)).result as { requests: RemoteHostPrompt[] } | undefined)?.requests ?? [];
    await expect.poll(async () => (await waiting(one)).length).toBe(1);
    one.close();
    const two = h.open("two");
    await two.enable();
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(two.shown()).toEqual([]);
    two.close();
    const back = h.open("one");
    await back.enable();
    await back.connected();
    const [prompt] = await waiting(back);
    expect(prompt).toMatchObject({ kind: "permission", chatId, workspaceId });
    const { requestId, resolverEpoch, turnId } = prompt!;
    const answer = { destination: { hostId, workspaceId }, requestId, resolverEpoch, turnId, kind: "permission" as const };
    expect(await back.service.answer(caller, hostId, answer, { decision: "allow" })).toMatchObject({ ok: true });
    back.close();
    const next = h.open("two");
    await next.enable();
    await next.connected();
  }, 40_000);

  it("ends every device's agents in a repository its owner retires, and only there", async () => {
    const h = await setup();
    const { hostId } = h.identity;
    const docs = path.join(h.t, "docs");
    execFileSync("git", ["clone", "-q", h.repo, docs]);
    await h.admin({ op: "repositories.approve", repositoryId: "docs", root: docs });
    const app = h.open("app");
    await app.enable();
    await app.connected();
    const all: RemoteCapability[] = ["read", "edit", "create-workspace", "run-agent"];
    const device = await h.device("phone", { web: all, docs: all });
    type Operate = (operation: "workspace.create" | "chats.upsert" | "AGENT_PROMPT", destination: RemoteDestination, params: Record<string, unknown>) => Promise<RemoteCallResult>;
    const sides = {
      app: { operate: ((...args) => app.service.operate(caller, hostId, ...args)) as Operate, pending: () => app.service.pending(caller, hostId), names: () => Object.keys(app.shown()[0]!.grant.repositories) },
      device: { operate: ((...args) => device.operate(...args)) as Operate, pending: () => device.pending(), names: () => Object.keys(device.grant.repositories) },
    };
    const started = new Map<string, string>();
    for (const [side, { operate }] of Object.entries(sides)) for (const repositoryId of ["web", "docs"]) {
      const created = await operate("workspace.create", { kind: "repository", hostId, repositoryId }, {});
      const dest = { kind: "workspace" as const, hostId, workspaceId: (created.result as { workspaceId: string }).workspaceId };
      const chatId = randomUUID();
      expect(await operate("chats.upsert", dest, { chat: { chatId } })).toMatchObject({ ok: true });
      expect(await operate("AGENT_PROMPT", dest, { chatId, prompt: "go" })).toMatchObject({ ok: true });
      started.set(chatId, `${side} ${repositoryId}`);
    }
    const waiting = async () => (await Promise.all(Object.values(sides).map(side => side.pending())))
      .flatMap(result => (result.result as { requests: RemoteHostPrompt[] }).requests.map(request => started.get(request.chatId))).sort();
    await expect.poll(waiting).toEqual(["app docs", "app web", "device docs", "device web"]);
    // Out of reach is not retired: approving something else must end nothing.
    fs.renameSync(docs, docs + "-away");
    const other = path.join(h.t, "other");
    execFileSync("git", ["clone", "-q", h.repo, other]);
    await h.admin({ op: "repositories.approve", repositoryId: "other", root: other });
    await new Promise(resolve => setTimeout(resolve, 300));
    fs.renameSync(docs + "-away", docs);
    expect(await waiting()).toHaveLength(4);
    await h.admin({ op: "repositories.retire", repositoryId: "web" });
    await expect.poll(waiting).toEqual(["app docs", "device docs"]);
    await expect.poll(() => [sides.app.names().sort(), sides.device.names()]).toEqual([["docs", "other"], ["docs"]]);
    // The last one a device had: it stays paired, with nothing it may do.
    await h.admin({ op: "repositories.retire", repositoryId: "docs" });
    await expect.poll(waiting).toEqual([]);
    await expect.poll(sides.device.names).toEqual([]);
    expect(device.closed).toBe(false);
    expect(await device.operate("workspace.create", { kind: "repository", hostId, repositoryId: "docs" }, {})).toEqual({ ok: false, reason: "repository-not-granted" });
  }, 60_000);

  it("attaches again after the host's data was restored from before it", async () => {
    const h = await setup();
    await h.stop();
    const data = path.join(h.profile, "data"), copy = path.join(h.t, "data-copy");
    fs.cpSync(data, copy, { recursive: true });
    await h.start();
    const app = h.open("app");
    await app.enable();
    await app.connected();
    app.close();
    await h.stop();
    fs.rmSync(data, { recursive: true });
    fs.cpSync(copy, data, { recursive: true });
    await h.start();
    const back = h.open("app");
    await back.enable();
    await back.connected();
    expect(await h.live()).toHaveLength(1);
  }, 40_000);

  it("stays out after the owner revoked it, however often it opens", async () => {
    const h = await setup();
    const app = h.open("app");
    await app.enable();
    await app.connected();
    await h.admin({ op: "grants.revoke", controllerId: (await h.live())[0]!.controllerId });
    await app.settled();
    expect(app.shown()).toMatchObject([{ connected: false, state: "access-revoked" }]);
    app.close();
    for (const name of ["app", "new"]) {
      const next = h.open(name);
      await next.enable();
      await next.settled();
      expect(next.shown().some(row => row.connected)).toBe(false);
      next.close();
    }
    expect(await h.live()).toEqual([]);
  });

  it("shows it under the name zeros setup offers here, and stays out after Forget, also at every next start", async () => {
    const h = await setup();
    const app = h.open("app");
    await app.enable();
    await app.connected();
    expect(app.shown()).toMatchObject([{ hostId: h.identity.hostId, name: "studio", carrier: "local" }]);
    // The app connects it again by itself without the mark others have for that, so a pause is said here too.
    const status = vi.spyOn(app.controller, "status").mockReturnValue({ connected: false, reading: { state: "host-not-running", cause: "remote-access-paused" } } as never);
    expect(app.shown()).toMatchObject([{ connected: false, paused: true }]);
    status.mockRestore();
    expect(app.service.forget(caller, h.identity.hostId)).toEqual({ ok: true });
    await app.settled();
    expect(app.shown()).toEqual([]);
    app.close();
    for (let start = 0; start < 2; start++) {
      const next = h.open("app");
      await next.enable();
      await next.settled();
      expect(next.shown()).toEqual([]);
      next.close();
    }
  });

  it("reaches nothing but this computer's host while the role is unread", async () => {
    const h = await setup();
    const app = h.open("app");
    await app.enable();
    await app.connected();
    app.close();
    const offline = h.open("app", { offline: true });
    expect(await offline.enable()).toEqual({ enabled: true, reason: "entitlement-unknown" });
    await offline.connected();
    const pending = {
      hostId: randomUUID(), profileId: randomUUID(), hostKey: "k", controllerKey: "k", pairingId: randomUUID(), pairingAlias: "zeros-" + randomUUID(),
      startedAt: 1, expiresAt: 2, label: "studio", carrier: "ssh",
    };
    vi.spyOn((offline.controller as unknown as { deps: { store: { getPending(alias: string): unknown } } }).deps.store, "getPending").mockReturnValue(pending);
    expect(await offline.service.recoverPairing(caller, pending.pairingAlias, randomUUID())).toEqual({ ok: false, reason: "entitlement-unknown" });
    expect(await offline.service.scanSshHost(caller, { host: "studio", port: 22 })).toEqual({ ok: false, reason: "entitlement-unknown" });
    expect(h.scan).not.toHaveBeenCalled();
    expect(h.dial).not.toHaveBeenCalled();
  });

  it("opens the running host offline, not a deleted one paired before it", async () => {
    const h = await setup();
    const first = h.open("app");
    await first.enable();
    await first.connected();
    first.close();
    await h.stop();
    const other = provisioned();
    h.state.profile = other.profile;
    await h.start();
    const second = h.open("app");
    await second.enable();
    await expect.poll(() => second.shown().find(row => row.connected)?.hostId, { timeout: 10_000 }).toBe(other.identity.hostId);
    second.close();
    const offline = h.open("app", { offline: true });
    await offline.enable();
    await expect.poll(() => offline.shown().find(row => row.connected)?.hostId, { timeout: 10_000 }).toBe(other.identity.hostId);
  }, 40_000);

  it("gains and loses repositories on the connection it has, as the owner approves and retires them", async () => {
    const h = await setup();
    const app = h.open("app");
    await app.enable();
    await app.connected();
    const names = () => Object.keys(app.shown()[0]!.grant.repositories).sort();
    const docs = path.join(h.t, "docs");
    execFileSync("git", ["clone", "-q", h.repo, docs]);
    await h.admin({ op: "repositories.approve", repositoryId: "docs", root: docs });
    await expect.poll(names, { timeout: 2000 }).toEqual(["docs", "web"]);
    expect(await app.service.operate(caller, h.identity.hostId, "workspace.create", { kind: "repository", hostId: h.identity.hostId, repositoryId: "docs" }, {})).toMatchObject({ ok: true });
    await h.admin({ op: "repositories.retire", repositoryId: "docs" });
    await expect.poll(names, { timeout: 2000 }).toEqual(["web"]);
    expect(app.shown()[0]!.connected).toBe(true);
    expect((await h.live())).toHaveLength(1);
  });

  it("shows a stopped host as stopped, and lists what it allows then too", async () => {
    const h = await setup();
    const app = h.open("app");
    await app.enable();
    await app.connected();
    const docs = path.join(h.t, "docs");
    execFileSync("git", ["clone", "-q", h.repo, docs]);
    await h.admin({ op: "repositories.approve", repositoryId: "docs", root: docs });
    app.close();
    await h.stop();
    const out: string[] = [];
    expect(await runHostCli(["grants", "list", "--profile", h.profile, "--json"], { io: { out: line => out.push(line), err: () => {} } })).toBe(0);
    const { grants } = JSON.parse(out[0]!) as { grants: { repositories: Record<string, string[]> }[] };
    expect(grants.map(grant => Object.keys(grant.repositories).sort())).toContainEqual(["docs", "web"]);
    const later = h.open("app");
    await later.enable();
    await expect.poll(() => later.shown()[0]?.state, { timeout: 5000 }).toBe("host-not-running");
    await h.start();
    await later.connected();
    expect(Object.keys(later.shown()[0]!.grant.repositories).sort()).toEqual(["docs", "web"]);
  }, 40_000);
});
