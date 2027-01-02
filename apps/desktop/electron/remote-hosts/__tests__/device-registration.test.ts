import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { remoteGithubSigned, RemoteGithubStandingSchema, RemoteGithubUseSchema } from "@zeros/protocol/remote-github";
import { RemoteMachineDeviceSchema, remoteMachineDeviceProof } from "@zeros/protocol/remote-machines";
import { loopbackDirectory } from "../../../src/engine/host/__tests__/directory-fixtures";
import { nodeRemoteCrypto } from "../../../src/engine/host/device-keys";
import { askDirectoryAt, DirectoryRequests } from "../../../src/engine/host/directory-requests";
import { HostDirectoryStore } from "../../../src/engine/host/directory-store";
import type { HostGithubAccess } from "../../../src/engine/host/github-access";
import { HostGithubStanding, standingDevice } from "../../../src/engine/host/github-standing";
import { HostDirectory } from "../../../src/engine/host/host-directory";
import { HostRepositories } from "../../../src/engine/host/repositories";
import { PROFILE, startHarness, tempDir, type Harness } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { DeviceRegistrations, machineRequest, type MachineRequest, type RegisteredHost } from "../device-registration";
import { GithubStandings } from "../github-standings";
import { RemoteHostsService, type RemoteHostsEvent, type RemoteHostsIdentity } from "../service";
import { pairWithHarness, socketCarrier, testController } from "./controller-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

const key = (letter: string) => letter.repeat(43);
const HOST: RegisteredHost = { hostId: randomUUID(), profileId: randomUUID(), hostKey: key("H"), controllerKey: key("D") };
const ME: RemoteHostsIdentity = { account: randomUUID(), session: randomUUID() }, MACHINE = randomUUID();
const machine = (change: Record<string, unknown> = {}) => ({ machineId: MACHINE, kind: "organization", organizationId: randomUUID(), name: "Build box",
  hostId: HOST.hostId, profileId: HOST.profileId, hostKey: HOST.hostKey, lastAnsweredAt: null, administer: false, devices: [], ...change });

describe("registering a device with Zeros", () => {
  function setup(answer: (method: string, path: string, body?: unknown) => { status: number; code?: string; data?: unknown } | Promise<never>) {
    let identity: RemoteHostsIdentity | null = ME;
    const calls: Array<{ method: string; path: string; body?: unknown }> = [], waits: number[] = [];
    let release: (() => void) | null = null;
    const request: MachineRequest = async (method, path, body) => {
      calls.push({ method, path, ...(body === undefined ? {} : { body }) });
      return { data: null, ...await answer(method, path, body) };
    };
    const registrations = new DeviceRegistrations({ request, identity: () => identity, now: () => 5, wait: (ms, signal) => {
      waits.push(ms);
      return new Promise(resolve => { release = resolve; signal.addEventListener("abort", () => resolve()); });
    } });
    const prove = vi.fn(async () => "S".repeat(86));
    return { registrations, calls, waits, prove, posts: () => calls.filter(call => call.method === "POST"), next: () => { release!(); }, become: (next: RemoteHostsIdentity | null) => { identity = next; },
      start: (host = HOST, owner = ME) => registrations.start(host, owner, prove) };
  }
  const list = (...machines: unknown[]) => ({ status: 200, data: { machines } });

  it("proves this pairing's key once, for the computer whose key the person checked", async () => {
    const t = setup(method => method === "GET" ? list(machine({ machineId: randomUUID(), hostKey: key("X") }), machine()) : { status: 204 });
    expect(await Promise.all([t.start(), t.start()])).toEqual(["listed", "listed"]);
    expect(await t.start()).toBe("listed");
    expect(t.posts()).toEqual([{ method: "POST", path: `/v1/remote-hosts/machines/${MACHINE}/devices`, body: { deviceKey: HOST.controllerKey, at: 5, signature: "S".repeat(86) } }]);
    expect(t.prove).toHaveBeenCalledExactlyOnceWith({ accountId: ME.account, machineId: MACHINE, at: 5 });
  });

  it("says whose each paired computer is, by one list, and nothing of one whose key the person never checked", async () => {
    const org = randomUUID(), mine = { ...HOST, hostId: randomUUID() }, other = { ...HOST, hostId: randomUUID() };
    const t = setup(() => list(machine({ organizationId: org }), machine({ hostId: mine.hostId, kind: "personal", organizationId: null }), machine({ hostId: other.hostId, hostKey: key("X") })));
    expect([...(await t.registrations.owners([HOST, mine, other], ME))!]).toEqual([[HOST.hostId, org], [mine.hostId, null]]);
    expect(t.calls).toHaveLength(1);
    expect(await setup(() => ({ status: 503 })).registrations.owners([HOST], ME)).toBeUndefined();
  });

  it("passes on the name Zeros lists that computer under, at the first try that finds it there", async () => {
    let listed: unknown[] = [machine({ hostKey: key("X"), name: "Another" })];
    const t = setup(method => method === "GET" ? list(...listed) : { status: 204 }), named = vi.fn();
    expect(await t.registrations.start(HOST, ME, t.prove, named)).toBe("later");
    expect(named).not.toHaveBeenCalled();
    listed = [machine()];
    t.next();
    await vi.waitFor(() => expect(named).toHaveBeenCalledExactlyOnceWith("Build box"));
  });

  it.each([
    ["no computer enrolled", []], ["another computer with this name", [machine({ hostId: randomUUID() })]], ["another profile", [machine({ profileId: randomUUID() })]],
    ["the same ids with another key", [machine({ hostKey: key("X") })]], ["a computer they only administer", [machine({ devices: null })]],
  ])("tells Zeros nothing of a paired computer it does not match: %s", async (_name, machines) => {
    const t = setup(() => list(...machines));
    expect(await t.start()).toBe("later");
    expect(t.calls).toEqual([{ method: "GET", path: "/v1/remote-hosts/machines" }]);
    expect(t.prove).not.toHaveBeenCalled();
  });

  it("says who is gone, and confirms only where Zeros names this pairing's own key", async () => {
    const projects = [randomUUID()], answers: Record<string, unknown[]> = {
      none: [], otherKey: [machine({ hostKey: key("X"), devices: [HOST.controllerKey] })], administers: [machine({ administer: true, devices: null })],
      otherDevice: [machine({ devices: [key("E")], projects })], own: [machine({ devices: [HOST.controllerKey], projects })], older: [machine({ devices: [HOST.controllerKey] })],
    };
    const gone = { gone: [HOST.hostId], confirmed: [], projects: {}, names: {} }, named = { [HOST.hostId]: projects }, names = { [HOST.hostId]: "Build box" };
    let asked = "";
    const t = setup(() => list(...answers[asked]!));
    const said: Record<string, unknown> = {};
    for (asked of Object.keys(answers)) said[asked] = await t.registrations.standing([HOST], ME);
    expect(said).toEqual({
      none: gone, otherKey: gone, administers: { gone: [], confirmed: [], projects: {}, names },
      otherDevice: { gone: [], confirmed: [], projects: named, names }, own: { gone: [], confirmed: [HOST.hostId], projects: named, names }, older: { gone: [], confirmed: [HOST.hostId], projects: {}, names },
    });
    expect(new Set(t.calls.map(call => call.path))).toEqual(new Set(["/v1/remote-hosts/machines?projects=1"]));
    expect(await setup(() => ({ status: 503 })).registrations.standing([HOST], ME)).toBeUndefined();
  });

  it("registers once for this sign-in where Zeros names the key already, and still counts as listed when that fails", async () => {
    let status = 503;
    const t = setup(method => method === "GET" ? list(machine({ devices: [HOST.controllerKey] })) : { status });
    expect(await t.start()).toBe("held");
    expect(t.waits).toEqual([]);
    status = 204;
    await vi.waitFor(async () => expect(await t.start()).toBe("listed"));
    expect(await t.start()).toBe("listed");
    expect(t.posts()).toHaveLength(2);
  });

  it("tries again on its own while Zeros can't be reached, and answers the first caller at once", async () => {
    let up = false;
    const t = setup(method => !up ? Promise.reject(new TypeError("fetch failed")) : method === "GET" ? list(machine()) : { status: 204 });
    expect(await t.start()).toBe("later");
    await vi.waitFor(() => expect(t.waits).toEqual([5_000]));
    t.next();
    await vi.waitFor(() => expect(t.waits).toEqual([5_000, 30_000]));
    up = true;
    t.next();
    await vi.waitFor(() => expect(t.posts()).toHaveLength(1));
    await vi.waitFor(async () => expect(await t.start()).toBe("listed"));
  });

  it("asks anew until somebody was added again, every minute, and gives up the tries before", async () => {
    let there = true;
    const t = setup(method => method === "GET" ? list(...(there ? [machine()] : [])) : there && !t.waits.length ? { status: 204 } : { status: 409, code: "machine_device_removed" });
    const again = () => t.registrations.again(HOST, ME, t.prove);
    expect(await t.start()).toBe("listed");
    there = false;
    const before = again();
    for (const waited of [[5_000], [5_000, 30_000], [5_000, 30_000, 60_000], [5_000, 30_000, 60_000, 60_000]]) {
      await vi.waitFor(() => expect(t.waits).toEqual(waited));
      t.next();
    }
    there = true;
    // Whoever asks meanwhile hears the same first try.
    const now = again(), joined = t.start();
    expect(await Promise.all([before, now, joined])).toEqual(["later", "refused", "refused"]);
    expect(t.posts()).toHaveLength(2);
  });

  it.each([429, 500, 503])("takes %i for no answer, never for a refusal", async status => {
    const t = setup(method => method === "GET" ? list(machine()) : { status });
    expect(await t.start()).toBe("later");
    await vi.waitFor(() => expect(t.waits).toHaveLength(1));
  });

  it.each(["machine_device_removed", "machine_device_taken"])("never asks again once Zeros says this key is spent: %s", async code => {
    const t = setup(method => method === "GET" ? list(machine()) : { status: 409, code });
    expect(await t.start()).toBe("refused");
    expect(await t.start()).toBe("refused");
    expect(t.posts()).toHaveLength(1);
    expect(t.waits).toEqual([]);
  });

  it("registers nothing signed out, as another account, or for a sign-in that ended while it waited", async () => {
    const t = setup(method => method === "GET" ? list(machine()) : { status: 204 });
    t.become(null);
    expect(await t.start()).toBe("later");
    t.become({ account: randomUUID(), session: randomUUID() });
    expect(await t.start()).toBe("later");
    expect(t.calls).toEqual([]);
    t.become(ME);
    t.prove.mockImplementationOnce(async () => { t.become({ account: randomUUID(), session: randomUUID() }); return "S".repeat(86); });
    expect(await t.start()).toBe("later");
    expect(t.posts()).toEqual([]);
  });

  it("stops at once when the person signs out, and starts anew for the next sign-in", async () => {
    let up = false;
    const t = setup(method => !up ? { status: 503 } : method === "GET" ? list(machine()) : { status: 204 });
    await t.start();
    await vi.waitFor(() => expect(t.waits).toHaveLength(1));
    t.registrations.stop();
    const asked = t.calls.length;
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(t.calls).toHaveLength(asked);
    up = true;
    expect(await t.start()).toBe("listed");
  });

  it("does not hold a new sign-in to a request the last one left open", async () => {
    let answer!: (reply: { status: number; data: unknown }) => void, first = true;
    const t = setup(method => {
      if (method !== "GET") return { status: 204 };
      if (!first) return list(machine());
      first = false;
      return new Promise<never>(resolve => { answer = resolve as never; });
    });
    void t.start();
    await vi.waitFor(() => expect(t.calls).toHaveLength(1));
    t.registrations.stop();
    expect(await t.start()).toBe("listed");
    answer(list(machine()));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(t.posts()).toHaveLength(1);
  });

  it("takes a forgotten pairing off the list, and lets the app forget it when Zeros is away", async () => {
    const t = setup(method => method === "GET" ? list(machine({ devices: [HOST.controllerKey] })) : { status: 204 });
    t.registrations.forget(HOST, ME);
    await vi.waitFor(() => expect(t.calls.at(-1)).toEqual({ method: "POST", path: `/v1/remote-hosts/machines/${MACHINE}/devices/remove`, body: { deviceKey: HOST.controllerKey } }));
    const away = setup(() => Promise.reject(new TypeError("fetch failed")));
    expect(() => away.registrations.forget(HOST, ME)).not.toThrow();
    await vi.waitFor(() => expect(away.calls).toHaveLength(1));
  });

  it("sends the sign-in only to the app's own control plane, never through a redirect", async () => {
    const sent: Array<[string, RequestInit]> = [];
    const request = machineRequest({ token: async () => "token", base: () => "https://api.example.test/p/x", fetch: async (url, init) => {
      sent.push([url, init]);
      return init.method === "POST" ? Response.json({ error: { code: "machine_device_removed", message: "no" } }, { status: 409 }) : new Response(null, { status: 204 });
    } });
    expect(await request("POST", "/v1/a", { b: 1 })).toMatchObject({ status: 409, code: "machine_device_removed" });
    expect(await request("DELETE", "/v1/a")).toEqual({ status: 204, data: null });
    expect(sent[0]).toMatchObject(["https://api.example.test/p/x/v1/a", { method: "POST", redirect: "error", body: '{"b":1}', headers: { authorization: "Bearer token" } }]);
    await expect(machineRequest({ token: async () => null, base: () => "", fetch: async () => { throw new Error("sent"); } })("GET", "/")).rejects.toThrow("signed out");
  });
});

describe("the app with an enrolled host", () => {
  const CALLER = { contents: 1, document: 1, appWindow: true };

  /** A real host, its directory asked over loopback HTTP, and the app's own service and controller. */
  async function world(options: { enrolled: boolean; kind?: "personal" | "organization"; local?: true; github?: string }) {
    const dir = tempDir(), repo = tempDir(), project = randomUUID(), account = randomUUID(), { kind = "organization" } = options, own = kind === "personal";
    cleanups.push(() => { for (const at of [dir, repo]) rmSync(at, { recursive: true, force: true }); });
    execFileSync("git", ["init", "-q", repo]);
    let plane: Awaited<ReturnType<typeof loopbackDirectory>> | null = null, requests: DirectoryRequests | null = null;
    const start = () => startHarness(dir, { device: signer ? { signer } : {}, sharedTurns: true, ...(options.github && { github: githubThere(options.github) }), async directory(deps) {
      if (!deps.db.prepare("SELECT 1 FROM host_repositories").get()) new HostRepositories(deps.db, { profileRoot: dir, desktopRoots: [] }).approve("web", repo);
      if (!enrolled) return undefined as never;
      if (!plane) {
        plane = await loopbackDirectory({ ...deps.identity, hostKey: deps.signer.publicKey }, {
          revision: 1, maxAgeMs: own ? null : 86_400_000, projects: own ? [] : [{ projectId: project, name: "Web" }],
          machine: { machineId: MACHINE, kind, ownerId: own ? account : randomUUID(), trustedPeople: !own, offlineHistory: "prohibited" },
          members: [{ accountId: account, name: "Priya", role: own ? "owner" : "member", trusted: !own, fullTerminal: false, git: null, devices: [],
            projects: own ? [] : [{ projectId: project, revision: 1, capabilities: ["read", "create-workspace"], otherWorkspaces: true, workspaceLimit: null }] }],
        });
        cleanups.push(() => plane!.close());
        new HostDirectoryStore(deps.db).enroll({ machineId: MACHINE, origin: plane.origin, trust: plane.trust, personalOwner: own ? account : null }, Date.now());
        deps.db.prepare("INSERT INTO host_repository_projects VALUES ('web', ?, 0)").run(project);
      }
      const directory = heard = HostDirectory.open({ ...deps, clock: { wall: Date.now, awake: () => performance.now() } })!;
      requests = new DirectoryRequests(directory, askDirectoryAt(plane.origin), { timing: { look: 50, held: 50 } });
      requests.start();
      await vi.waitFor(() => expect(directory.machine).not.toBeNull(), { timeout: 5_000 });
      return directory;
    } });
    /** Zeros' part: only a word that a listed device signed for this computer gives an access. */
    const uses: string[] = [], zeros = { enabled: true }, asked = vi.fn(async () => true);
    const githubThere = (name: string): NonNullable<NonNullable<Parameters<typeof startHarness>[1]>["github"]> => ({ controllers, ...deps }, directory) => ({
      github: { project: () => name } as unknown as HostGithubAccess,
      standing: new HostGithubStanding({
        ...deps, deviceKey: id => controllers.deviceKey(id), device: key => standingDevice(controllers.device(key), directory), repositories: () => [{ project: name, gitDir: repo + "/.git" }],
        ask: async ({ payload }) => {
          const { standing } = RemoteGithubUseSchema.parse(JSON.parse(payload)), word = RemoteGithubStandingSchema.parse(JSON.parse(standing.payload));
          const counts = zeros.enabled && word.hostId === deps.hostId && plane!.facts.members[0]!.devices.includes(standing.deviceKey) &&
            nodeRemoteCrypto.verify(standing.deviceKey, remoteGithubSigned("standing", standing.payload), standing.signature);
          if (counts) uses.push(word.project);
          return Buffer.from(JSON.stringify(counts ? { state: "token", token: "ghu_for_programs", expiresInMs: 500_000 } : { state: "refused", reason: "ended" }));
        },
      }),
    });
    let heard: HostDirectory | null = null, enrolled = options.enrolled, signer: Harness["hostSigner"] = null;
    /** The host tells its sessions what changed for them, as `composeHostServices` has it. */
    const telling = (h: Harness) => { if (heard) { const before = heard.onChange; heard.onChange = ids => { before(ids); for (const id of ids) h.controllers.accessChanged(id); }; } return h; };
    let h = telling(await start());
    signer = h.hostSigner;
    const stopHost = async () => { await requests?.stop(); requests = null; await h.transport.stop(); h.db.close(); };
    cleanups.push(() => stopHost());
    const c = await testController(socketCarrier(() => h.socketPath), { account, localSocket: () => h.socketPath });

    let reachable = true, gone = false, called = "Build box", identity: RemoteHostsIdentity | null = { account, session: randomUUID() };
    const posted: string[] = [], signIns = new Map<string, string>(), removed = new Set<string>();
    const request: MachineRequest = async (method, _path, body) => {
      if (!reachable) throw new TypeError("fetch failed");
      const audience = { hostId: h.pairings ? c.store.list()[0]!.hostId : "", profileId: c.store.list()[0]!.profileId, hostKey: signer!.publicKey };
      const member = plane?.facts.members[0];
      if (method === "GET") return { status: 200, data: { machines: member && !gone ? [{ machineId: MACHINE, kind, organizationId: own ? null : randomUUID(), name: called, ...audience,
        lastAnsweredAt: null, administer: false, devices: member.devices }] : [] } };
      const input = RemoteMachineDeviceSchema.parse(body);
      if (!nodeRemoteCrypto.verify(input.deviceKey, Buffer.from(remoteMachineDeviceProof({ accountId: account, machineId: MACHINE, at: input.at })), input.signature)) return { status: 403, code: "machine_proof_invalid", data: null };
      if (removed.has(input.deviceKey)) return { status: 409, code: "machine_device_removed", data: null };
      posted.push(input.deviceKey);
      signIns.set(input.deviceKey, identity!.session);
      if (!member!.devices.includes(input.deviceKey)) plane!.publish({ members: [{ ...member!, devices: [...member!.devices, input.deviceKey] }] });
      return { status: 204, data: null };
    };
    const github = new GithubStandings({
      hosts: { connected: () => app.githubHosts().connected(), show: id => app.githubHosts().show(id), allow: (...input) => app.githubHosts().allow(...input), agreed: (...input) => app.githubHosts().agreed(...input) },
      ask: () => asked, request: async (method, path) => {
        if (path.endsWith("/connection")) return { status: 200, data: { connected: true } };
        if (method !== "GET") zeros.enabled = method === "PUT";
        return { status: 200, data: { enabled: zeros.enabled } };
      },
    });
    const events: RemoteHostsEvent[] = [];
    let member: Awaited<ReturnType<typeof loopbackDirectory>>["facts"]["members"][number] | undefined;
    const registrations = new DeviceRegistrations({ request, identity: () => identity });
    const app = new RemoteHostsService({ controller: id => id === account ? c.controller : null, identity: () => identity, authorizer: { entitled: () => true },
      emit: (_owner, event) => events.push(event), registrations, github, setupName: () => "ip-172-16-0-2" });
    cleanups.push(() => { registrations.stop(); app.contentsEnded(CALLER.contents); c.controller.shutdown(); });
    expect(app.setEnabled(CALLER, true)).toEqual({ enabled: true });
    return { c, app, github, uses, asked, posted, account, events, registrations, refusal: () => heard!.refusal(c.store.list()[0]!.controllerId), session: () => identity!.session,
      signIn() {
        app.sessionRetired(identity!);
        identity = { account, session: randomUUID() };
        expect(app.setEnabled(CALLER, true)).toEqual({ enabled: true });
      },
      /** What the person's other device does with "Sign out". */
      signOutFromElsewhere(session: string) {
        const member = plane!.facts.members[0]!, lost = member.devices.filter(device => signIns.get(device) === session);
        for (const device of lost) removed.add(device);
        plane!.publish({ members: [{ ...member, devices: member.devices.filter(device => !lost.includes(device)) }] });
      },
      /** An administrator takes the person off this computer, or adds them again. Their devices go with them, and Zeros takes none of those keys back. */
      people(there: boolean) {
        const row = member ??= plane!.facts.members[0]!;
        for (const { devices } of plane!.facts.members) for (const device of devices) removed.add(device);
        plane!.publish({ members: there ? [{ ...row, devices: [] }] : [] });
      },
      pair: () => pairWithHarness(h, c, { web: ["read", "create-workspace", ...(options.github ? ["push-publish" as const] : [])] }, undefined, options.local && PROFILE),
      reach: (value: boolean) => { reachable = value; }, signOut: () => { identity = null; }, pause: (on: boolean) => plane!.pause(on),
      away: () => h.transport.stop(),
      /** The person takes this computer out of their account on another device. It hears so as a list that names no device. */
      leaveAccount() {
        gone = true;
        plane!.publish({ members: plane!.facts.members.map(member => ({ ...member, devices: [] })) });
      },
      /** Somebody at that computer ends this device's access. */
      revoke: () => { h.controllers.revoke(c.store.list()[0]!.controllerId); },
      async enrollNow() { await stopHost(); enrolled = true; h = telling(await start()); }, called: (name: string) => { called = name; } };
  }
  const connect = (w: Awaited<ReturnType<typeof world>>) => w.app.connect(CALLER, w.c.store.list()[0]!.hostId);
  const list = (w: Awaited<ReturnType<typeof world>>) => w.app.read(CALLER, w.c.store.list()[0]!.hostId, "workspace.list", undefined, {});

  it("lets a newly paired device in with one Connect", async () => {
    const w = await world({ enrolled: true });
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    expect(w.posted).toEqual([w.c.store.list()[0]!.controllerKey]);
    expect(await list(w)).toMatchObject({ ok: true, result: { workspaces: [] } });
  }, 20_000);

  it("lets in a device paired before the host was enrolled, once", async () => {
    const w = await world({ enrolled: false });
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    expect(w.posted).toEqual([]);
    await w.enrollNow();
    await vi.waitFor(async () => expect(await connect(w)).toEqual({ ok: true }), { timeout: 10_000 });
    expect(w.posted).toHaveLength(1);
  }, 30_000);

  it("keeps the pairing and says the device is not listed while Zeros can't be reached, then goes on", async () => {
    const w = await world({ enrolled: true });
    w.reach(false);
    await w.pair();
    const pairing = () => w.c.store.list().map(({ lastSeen: _lastSeen, ...host }) => host), before = pairing();
    expect(await connect(w)).toEqual({ ok: false, reason: "device-not-listed" });
    expect(pairing()).toEqual(before);
    expect(w.posted).toEqual([]);
    w.reach(true);
    // The first retry on its own comes after five seconds; no one has to press anything for it.
    await vi.waitFor(() => expect(w.posted).toHaveLength(1), { timeout: 8_000 });
    expect(await connect(w)).toEqual({ ok: true });
  }, 30_000);

  it("keeps access when it signs out itself, and loses it for good once a later sign-in is signed out from elsewhere", async () => {
    const w = await world({ enrolled: true }), first = w.session();
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    w.signIn();
    await vi.waitFor(async () => expect(await connect(w)).toEqual({ ok: true }));
    await vi.waitFor(() => expect(w.posted).toHaveLength(2));
    // The first sign-in no longer stands for this device.
    w.signOutFromElsewhere(first);
    expect(await list(w)).toMatchObject({ ok: true });
    for (let start = 0; start < 2; start++) {
      w.app.disconnect(CALLER, w.c.store.list()[0]!.hostId);
      expect(await connect(w)).toEqual({ ok: true });
    }
    expect(w.posted).toHaveLength(2);

    expect(await w.app.saveWorkspaces(CALLER, w.c.store.list()[0]!.hostId, [])).toEqual({ ok: true });
    expect(await w.app.savedWorkspaces(CALLER)).toMatchObject({ result: { hosts: [{}] } });
    w.signOutFromElsewhere(w.session());
    await vi.waitFor(() => expect(w.refusal()).toBe("not-a-member"));
    w.signIn();
    // Whichever says it first, the computer or Zeros.
    expect(["not-a-member", "access-revoked"]).toContain((await connect(w)).reason);
    await vi.waitFor(async () => expect(await w.app.savedWorkspaces(CALLER)).toEqual({ ok: true, result: { hosts: [] } }));
    expect(w.posted).toHaveLength(2);
  }, 30_000);

  it("registers for a new sign-in also while the computer is away, and hears there that it was signed out from elsewhere", async () => {
    const w = await world({ enrolled: true });
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(() => expect(w.posted).toHaveLength(1));
    expect(await w.app.saveWorkspaces(CALLER, w.c.store.list()[0]!.hostId, [])).toEqual({ ok: true });
    await w.away();
    w.signIn();
    await vi.waitFor(() => expect(w.posted).toHaveLength(2));
    expect(w.app.hosts(CALLER).hosts[0]!.state).not.toBe("access-revoked");
    w.signOutFromElsewhere(w.session());
    w.signIn();
    await vi.waitFor(() => expect(w.app.hosts(CALLER).hosts[0]).toMatchObject({ state: "access-revoked" }));
    await vi.waitFor(async () => expect(await w.app.savedWorkspaces(CALLER)).toEqual({ ok: true, result: { hosts: [] } }));
    expect(w.posted).toHaveLength(2);
  }, 20_000);

  const told = (w: Awaited<ReturnType<typeof world>>) => w.events.filter(event => event.kind === "access-ended").length;
  const back = (w: Awaited<ReturnType<typeof world>>) => w.events.filter(event => event.kind === "access-back").length;
  const endings = (w: Awaited<ReturnType<typeof world>>) => w.events.flatMap(event => event.kind === "computer-ended" ? [event.by] : []);
  const shown = (w: Awaited<ReturnType<typeof world>>) => w.app.hosts(CALLER).hosts[0]!;

  it("shows a computer on this Mac under the name its person gave it, as soon as Zeros lists it and at every start after", async () => {
    const w = await world({ enrolled: true, kind: "personal", local: true });
    const start = () => { w.app.contentsEnded(CALLER.contents); expect(w.app.setEnabled(CALLER, true)).toEqual({ enabled: true }); };
    w.reach(false);
    await w.pair();
    expect(await connect(w)).toEqual({ ok: false, reason: "device-not-listed" });
    expect(shown(w)).toMatchObject({ name: "ip-172-16-0-2", carrier: "local" });
    w.reach(true);
    // At the next try, without a press or a start.
    await vi.waitFor(() => expect(shown(w).name).toBe("Build box"), { timeout: 8_000 });
    expect(w.events.filter(event => event.kind === "hosts").at(-1)).toMatchObject({ hosts: [{ name: "Build box" }] });
    expect(w.app.cloudSeat()?.computers).toMatchObject([{ name: "Build box" }]);
    w.reach(false);
    start();
    expect(shown(w).name).toBe("Build box");
    w.reach(true);
    expect(await connect(w)).toEqual({ ok: true });
    // The first try had no answer, so this sign-in is registered once more. After that nothing asks again.
    await vi.waitFor(() => expect(w.posted).toHaveLength(2));
    start();
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await list(w)).toMatchObject({ ok: true }));
    expect(w.posted).toHaveLength(2);
    // As an earlier version left it: registered, without having read the name.
    w.c.store.rename(w.c.store.list()[0]!.hostId, "This Mac");
    start();
    expect(shown(w).name).toBe("ip-172-16-0-2");
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(() => expect(shown(w).name).toBe("Build box"));
  }, 30_000);

  const allowed = async (w: Awaited<ReturnType<typeof world>>) => (await w.app.githubHosts().show(w.c.store.list()[0]!.hostId))?.map(({ project, until, answer }) => [project, until !== null, answer]);
  const create = (w: Awaited<ReturnType<typeof world>>, hostId = w.c.store.list()[0]!.hostId) => w.app.operate(CALLER, hostId, "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});

  it("lets programs on the person's own computer use GitHub once they agreed, and ends it with the switch", async () => {
    const w = await world({ enrolled: true, kind: "personal", github: "me/web" });
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await allowed(w)).toEqual([["me/web", false, null]]));
    await w.github.connected(w.c.store.list()[0]!.hostId);
    expect([w.asked.mock.calls, w.uses]).toEqual([[], []]);
    expect(await create(w)).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect(await allowed(w)).toEqual([["me/web", true, "works"]]));
    expect(w.asked.mock.calls).toEqual([[w.c.store.list()[0]!.label, "web", "me/web", true]]);
    expect(w.uses).toEqual(["me/web"]);
    expect(w.app.uncertain(CALLER, w.c.store.list()[0]!.hostId)).toMatchObject({ ok: true, result: { sends: [] } });

    expect(await w.github.set(false)).toEqual({ enabled: false, connected: true, login: null });
    await vi.waitFor(async () => expect(await allowed(w)).toEqual([["me/web", false, null]]));
    expect(await create(w)).toMatchObject({ ok: true });
    expect(await w.github.set(true)).toMatchObject({ enabled: true });
    await vi.waitFor(async () => expect(await allowed(w)).toEqual([["me/web", true, "works"]]));
    expect(w.asked).toHaveBeenCalledOnce();
  }, 20_000);

  it("asks nothing about this computer's own projects, and signs nothing for an organization's", async () => {
    const own = await world({ enrolled: true, kind: "personal", local: true, github: "me/web" });
    await own.pair();
    expect(await connect(own)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await allowed(own)).toEqual([["me/web", true, "works"]]));
    const other = await world({ enrolled: true, github: "acme/web" });
    await other.pair();
    expect(await connect(other)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await create(other)).toMatchObject({ ok: true }));
    expect(await other.app.githubHosts().show(other.c.store.list()[0]!.hostId)).toBeNull();
    expect([own.asked.mock.calls, other.asked.mock.calls, other.uses]).toEqual([[], [], []]);
  }, 30_000);

  it("goes on as before with an older computer, which keeps no such permission", async () => {
    const w = await world({ enrolled: true, kind: "personal" });
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    const { hostId } = w.c.store.list()[0]!;
    await vi.waitFor(async () => expect(await w.app.githubHosts().show(hostId)).toBeNull());
    expect(await w.github.first(hostId)).toEqual([]);
    expect(await create(w)).toMatchObject({ ok: true });
    await w.github.used(hostId, "web");
    for (const on of [false, true]) expect(await w.github.set(on)).toMatchObject({ enabled: on });
    expect(await w.app.githubHosts().allow(hostId, null)).toBe(false);
    expect(w.asked).not.toHaveBeenCalled();
    expect(w.app.uncertain(CALLER, hostId)).toMatchObject({ ok: true, result: { sends: [] } });
    expect(await list(w)).toMatchObject({ ok: true });
  }, 20_000);

  it.each(["personal", "organization"] as const)("shows another computer under the name Zeros lists it, a %s one", async kind => {
    const w = await world({ enrolled: true, kind });
    const start = () => { w.app.contentsEnded(CALLER.contents); expect(w.app.setEnabled(CALLER, true)).toEqual({ enabled: true }); };
    await w.pair();
    const { label, hostId } = w.c.store.list()[0]!;
    expect(label).not.toBe("Build box");
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(() => expect(shown(w).name).toBe("Build box"));
    expect(w.events.filter(event => event.kind === "hosts").at(-1)).toMatchObject({ hosts: [{ name: "Build box" }] });
    // It got another name meanwhile: heard when this Mac wakes, with the connection as it is.
    w.called("Build box 2");
    w.app.reconnect();
    await vi.waitFor(() => expect(shown(w)).toMatchObject({ name: "Build box 2", connected: true }));
    // As an earlier version left it, and now it's away.
    w.c.store.rename(hostId, label);
    await w.away();
    w.reach(false);
    start();
    expect(shown(w).name).toBe(label);
    w.reach(true);
    start();
    await vi.waitFor(() => expect(shown(w).name).toBe("Build box 2"));
    expect(w.posted).toHaveLength(1);
  }, 20_000);

  it("leaves the name of a computer that Zeros doesn't list, or lists without one", async () => {
    const w = await world({ enrolled: false });
    await w.pair();
    const { label } = w.c.store.list()[0]!;
    expect(await connect(w)).toEqual({ ok: true });
    expect(shown(w).name).toBe(label);
    w.called("");
    await w.enrollNow();
    await vi.waitFor(async () => expect(await connect(w)).toEqual({ ok: true }), { timeout: 10_000 });
    await vi.waitFor(() => expect(w.posted).toHaveLength(1));
    w.app.reconnect();
    await vi.waitFor(async () => expect(await list(w)).toMatchObject({ ok: true }));
    expect(shown(w).name).toBe(label);
  }, 30_000);

  it("says of the person's own computer that this device has to be added again, also after a restart, until it is", async () => {
    const w = await world({ enrolled: true, kind: "personal" });
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await list(w)).toMatchObject({ ok: true }));
    await vi.waitFor(() => expect(shown(w)).toMatchObject({ connected: true, organizationId: null }));
    expect(shown(w).takenOff).toBeUndefined();
    await vi.waitFor(() => expect(w.posted).toHaveLength(1));
    w.signOutFromElsewhere(w.session());
    await vi.waitFor(() => expect(w.refusal()).toBe("not-a-member"));
    for (let start = 0; start < 2; start++) {
      w.signIn();
      expect(["not-a-member", "access-revoked"]).toContain((await connect(w)).reason);
      await vi.waitFor(() => expect(shown(w)).toMatchObject({ connected: false, takenOff: true }));
    }
    // Nobody took anything from this person, so there is nothing to tell them.
    expect([told(w), back(w), shown(w).noAccess, endings(w), shown(w).endedBy]).toEqual([0, 0, undefined, [], undefined]);
    const { hostId } = w.c.store.list()[0]!;
    expect(w.app.forget(CALLER, hostId)).toMatchObject({ ok: true });
    expect(w.app.hosts(CALLER).hosts).toEqual([]);
  }, 30_000);

  it.each(["personal", "organization"] as const)("says it too when Zeros is the first to say so, without a press on Connect: %s", async kind => {
    const w = await world({ enrolled: true, kind });
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await list(w)).toMatchObject({ ok: true }));
    await vi.waitFor(() => expect(w.posted).toHaveLength(1));
    expect(await w.app.saveWorkspaces(CALLER, w.c.store.list()[0]!.hostId, [])).toEqual({ ok: true });
    // The computer is off when the other device signs everything out, so only Zeros' list can tell.
    await w.away();
    w.signIn();
    await vi.waitFor(() => expect(w.posted).toHaveLength(2));
    w.signOutFromElsewhere(w.session());
    w.signIn();
    await vi.waitFor(() => expect(shown(w)).toMatchObject({ connected: false, state: "access-revoked" }), { timeout: 8_000 });
    await vi.waitFor(() => expect(shown(w)).toMatchObject({ takenOff: true }));
    expect(shown(w).noAccess).toBeUndefined();
    expect([endings(w), shown(w).endedBy]).toEqual([[], undefined]);
  }, 20_000);

  const ready = async (options: Parameters<typeof world>[0]) => {
    const w = await world(options);
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await list(w)).toMatchObject({ ok: true }));
    if (options.enrolled) await vi.waitFor(() => expect(w.posted).toHaveLength(1));
    return w;
  };
  const restart = (w: Awaited<ReturnType<typeof world>>) => { w.app.contentsEnded(CALLER.contents); expect(w.app.setEnabled(CALLER, true)).toEqual({ enabled: true }); };
  const later = () => new Promise(resolve => setTimeout(resolve, 400));

  it.each([["in the account", true], ["that Zeros never listed", false]] as const)("says once that a computer %s ended this device's access itself, also over a restart", async (_name, enrolled) => {
    const w = await ready({ enrolled, kind: "personal" });
    w.revoke();
    await vi.waitFor(() => expect(endings(w)).toEqual(["computer"]), { timeout: 6_000 });
    expect(shown(w)).toMatchObject({ connected: false, takenOff: true, endedBy: "computer" });
    for (let start = 0; start < 2; start++) {
      restart(w);
      w.app.reconnect();
      expect(shown(w)).toMatchObject({ takenOff: true, endedBy: "computer" });
      expect((await connect(w)).reason).toBe("access-revoked");
    }
    await later();
    expect([endings(w), told(w)]).toEqual([["computer"], 0]);
  }, 20_000);

  it("says once that the computer left the account, whether the computer or only Zeros' list still tells", async () => {
    for (const off of [false, true]) {
      const w = await ready({ enrolled: true, kind: "personal" });
      expect(await w.app.saveWorkspaces(CALLER, w.c.store.list()[0]!.hostId, [])).toEqual({ ok: true });
      if (off) await w.away();
      w.leaveAccount();
      if (off) w.app.reconnect();
      await vi.waitFor(() => expect(endings(w)).toEqual(["account"]), { timeout: 8_000 });
      expect(shown(w)).toMatchObject({ connected: false, takenOff: true, endedBy: "account" });
      restart(w);
      w.app.reconnect();
      await later();
      expect([endings(w), told(w), shown(w).endedBy]).toEqual([["account"], 0, "account"]);
    }
  }, 40_000);

  it("says neither without Zeros' list, and the right one once it can be read", async () => {
    for (const removed of [false, true]) {
      const w = await ready({ enrolled: true, kind: "personal" });
      w.reach(false);
      // `zeros host release` takes it out of the account first and ends every device's access after that.
      if (removed) w.leaveAccount();
      w.revoke();
      await vi.waitFor(() => expect(shown(w)).toMatchObject({ connected: false, takenOff: true }), { timeout: 6_000 });
      restart(w);
      await later();
      expect([endings(w), shown(w).endedBy]).toEqual([[], undefined]);
      w.reach(true);
      w.app.reconnect();
      await vi.waitFor(() => expect(endings(w)).toEqual([removed ? "account" : "computer"]));
    }
  }, 40_000);

  it("follows a computer that leaves the account after it ended this device's access, without a second word", async () => {
    const w = await ready({ enrolled: true, kind: "personal" });
    w.revoke();
    await vi.waitFor(() => expect(endings(w)).toEqual(["computer"]), { timeout: 6_000 });
    w.leaveAccount();
    w.app.reconnect();
    await vi.waitFor(() => expect(shown(w).endedBy).toBe("account"));
    expect(endings(w)).toEqual(["computer"]);
  }, 20_000);

  it("leaves an organization's computer to its own words, and this Mac's own without any", async () => {
    const other = await ready({ enrolled: true }), here = await ready({ enrolled: true, kind: "personal", local: true });
    for (const w of [other, here]) {
      w.revoke();
      await vi.waitFor(() => expect(shown(w).connected).toBe(false), { timeout: 6_000 });
      await later();
      expect([endings(w), shown(w).endedBy]).toEqual([[], undefined]);
    }
  }, 30_000);

  it("says once that an administrator took the person's access, and once that they were added again, and keeps the connection", async () => {
    const w = await world({ enrolled: true });
    await w.pair();
    // The device was only just added: no person either, and nothing to say.
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await list(w)).toMatchObject({ ok: true }));
    expect([told(w), back(w), shown(w).noAccess]).toEqual([0, 0, undefined]);
    w.people(false);
    await vi.waitFor(() => expect(told(w)).toBe(1), { timeout: 6_000 });
    expect(shown(w)).toMatchObject({ connected: true, noAccess: true });
    w.people(true);
    await vi.waitFor(() => expect(back(w)).toBe(1), { timeout: 9_000 });
    expect(shown(w)).toMatchObject({ connected: true, noAccess: true });
    // Nor at any later start.
    w.signIn();
    w.app.reconnect();
    await vi.waitFor(async () => expect((await connect(w)).reason).toBe("not-a-member"));
    expect([told(w), back(w), shown(w).noAccess]).toEqual([1, 1, true]);
  }, 30_000);

  it("says both at the next start when the app was closed, not again after that, and not beside the person's own Connect", async () => {
    const w = await world({ enrolled: true });
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await list(w)).toMatchObject({ ok: true }));
    const { hostId } = w.c.store.list()[0]!, repository = { repositoryId: "web", name: "web" };
    const made = await w.app.operate(CALLER, hostId, "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
    const { workspaceId } = made.result as { workspaceId: string }, workspace = { workspaceId, name: "Menu", repository, github: null, updatedAt: 1 };
    expect(await list(w)).toMatchObject({ result: { workspaces: [{ workspaceId }] } });
    expect(await w.app.saveWorkspaces(CALLER, hostId, [workspace])).toEqual({ ok: true });
    w.app.contentsEnded(CALLER.contents);
    w.people(false);
    await vi.waitFor(() => expect(w.refusal()).toBe("not-a-member"));
    w.signIn();
    await vi.waitFor(() => expect(told(w)).toBe(1), { timeout: 8_000 });
    expect(shown(w)).toMatchObject({ connected: false, noAccess: true });
    // Connect answers for itself.
    expect(["not-a-member", "access-revoked"]).toContain((await connect(w)).reason);
    w.app.contentsEnded(CALLER.contents);
    w.people(true);
    w.signIn();
    await vi.waitFor(() => expect(back(w)).toBe(1), { timeout: 8_000 });
    w.signIn();
    w.app.reconnect();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect([told(w), back(w), shown(w).noAccess]).toEqual([1, 1, true]);
  }, 40_000);

  it("leaves it to the person's own Connect to say it, also where only Zeros still knows", async () => {
    const w = await world({ enrolled: true });
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await list(w)).toMatchObject({ ok: true }));
    const { hostId } = w.c.store.list()[0]!, repository = { repositoryId: "web", name: "web" };
    const made = await w.app.operate(CALLER, hostId, "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
    const { workspaceId } = made.result as { workspaceId: string };
    expect(await list(w)).toMatchObject({ result: { workspaces: [{ workspaceId }] } });
    expect(await w.app.saveWorkspaces(CALLER, hostId, [{ workspaceId, name: "Menu", repository, github: null, updatedAt: 1 }])).toEqual({ ok: true });
    expect(w.app.disconnect(CALLER, hostId)).toEqual({ ok: true });
    w.people(false);
    await w.away();
    const status = w.c.controller.status.bind(w.c.controller);
    vi.spyOn(w.c.controller, "status").mockImplementation(id => ({ ...status(id), reading: { state: "unreachable", cause: "relay-pass-revoked" } }));
    expect(await connect(w)).toMatchObject({ ok: false, reason: "access-revoked" });
    expect([told(w), shown(w).noAccess]).toEqual([0, true]);
  }, 20_000);

  it("takes a computer that only can't tell who may use it for no word about anyone", async () => {
    const w = await world({ enrolled: true });
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await list(w)).toMatchObject({ ok: true }));
    const { hostId } = w.c.store.list()[0]!, frame = { type: "access" as const, account: null, machine: { kind: "organization" as const, offlineHistory: "prohibited" as const }, changed: [], removed: [] };
    const moved = Reflect.get(w.app, "accessMoved").bind(w.app) as (hostId: string, access: object) => Promise<void>;
    await moved(hostId, { ...frame, expiresInMs: 0 });
    expect([told(w), shown(w).noAccess]).toEqual([0, undefined]);
    await moved(hostId, { ...frame, expiresInMs: 60_000 });
    expect([told(w), shown(w).noAccess]).toEqual([1, true]);
  }, 20_000);

  it("says nothing about anybody's access while Zeros has paused connections", async () => {
    const w = await world({ enrolled: true });
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await list(w)).toMatchObject({ ok: true }));
    w.pause(true);
    await vi.waitFor(() => expect(shown(w)).toMatchObject({ connected: false, paused: true }), { timeout: 8_000 });
    expect(await connect(w)).toEqual({ ok: false, reason: "remote-access-paused" });
    expect([told(w), shown(w).noAccess]).toEqual([0, undefined]);
  }, 20_000);

  it("takes a list without this person for no word about them from a computer that hasn't let this app in yet", async () => {
    const w = await world({ enrolled: true });
    await w.pair();
    expect(await connect(w)).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await list(w)).toMatchObject({ ok: true }));
    const { hostId } = w.c.store.list()[0]!;
    w.app.disconnect(CALLER, hostId);
    // What a computer from before sends while Zeros has paused connections, ahead of its refusal.
    const moved = Reflect.get(w.app, "accessMoved").bind(w.app) as (hostId: string, access: object) => Promise<void>;
    await moved(hostId, { type: "access", account: null, machine: { kind: "organization", offlineHistory: "prohibited" }, expiresInMs: 60_000, changed: [], removed: [] });
    expect([told(w), shown(w).noAccess]).toEqual([0, undefined]);
  }, 20_000);

  it("registers nothing for a signed-out app", async () => {
    const w = await world({ enrolled: true });
    await w.pair();
    w.signOut();
    expect((await connect(w)).ok).toBe(false);
    expect(w.posted).toEqual([]);
  }, 20_000);
});
