import { HostTerminals } from "../terminals";
import { HostAdminChannel } from "../admin-channel";
import { runDeviceCli, runHostCli } from "../cli";
import { addStartFile } from "../../../cli-name";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID, type KeyObject } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentHandover, RemoteAutomation } from "@zeros/protocol/agent-handover";
import type { RemoteDirectory } from "@zeros/protocol/remote-directory";
import { REMOTE_GITHUB_STANDING_MS, remoteGithubSigned } from "@zeros/protocol/remote-github";
import { HostAgentsListSchema } from "@zeros/protocol/remote-host-agents";
import type { HostAutomation } from "@zeros/protocol/remote-host-automation";
import type { RemoteAccessFrame, RemoteWorkspaceAccess } from "@zeros/protocol/remote-authority";
import type { RemoteCapability, RemotePrincipal } from "@zeros/protocol/remote-host";
import { directorySigner } from "../../../../../control-plane/src/remote-hosts/directory-signer";
import { HOST, operation, PROFILE, repoDestination, ScriptedPort, tempDir as madeDir, workspaceDestination } from "../../transport/__tests__/remote-host-fixtures";
import { hostDeviceSigner, type HostKeyStore } from "../device-key-store";
import { generateDeviceKey } from "../device-keys";
import { HostDirectoryStore } from "../directory-store";
import { HostAgentInventory } from "../agent-inventory";
import { hostAgentRulesFile, readForbiddenAgents } from "../agent-settings";
import { HostSignIns, type SignInPty } from "../agent-sign-in";
import { HostAgents } from "../host-agents";
import type { installHostAgent } from "../agent-cli";
import { AgentInstallError, type InstallFailure } from "../agent-install";
import { agentReleases } from "../agent-releases";
import { HostInstalls } from "../host-installs";
import { askDirectoryAt, DirectoryNotAnswered, DirectoryRequests, type DirectoryProblem } from "../directory-requests";
import { openHostStateDb } from "../host-db";
import { HostDirectory } from "../host-directory";
import type { HostGithubCommands } from "../github-commands";
import { composeHostServices, serveHost, type ComposedHostServices, type HostServeProfile } from "../serve";
import { hostTurnLimits } from "../turn-limits";
import { loopbackDirectory } from "./directory-fixtures";
import { connectDevice } from "./people-fixtures";
import { madeProfileRoot, posixOnly } from "./profile-fixtures";

vi.mock("../turn-limits", async load => {
  const real = await load<typeof import("../turn-limits")>();
  return { ...real, hostTurnLimits: vi.fn(real.hostTurnLimits) };
});

const HOUR = 3_600_000, DAY = 24 * HOUR;
const ORG = randomUUID(), MACHINE = randomUUID(), WEB = randomUUID();
const ARUN = randomUUID(), PRIYA = randomUUID(), SAM = randomUUID();
const ALL: RemoteCapability[] = ["read", "edit", "create-workspace", "commit-local", "push-publish", "run-agent", "terminal"];
type Member = RemoteDirectory["members"][number];
/** A Mac's temporary folder is a link, and a host refuses linked paths. */
const tempDir = (prefix: string) => fs.realpathSync.native(madeDir(prefix));

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

/** A wall clock and one that stops while the computer sleeps; real time passes in both. */
function computer() {
  let slept = 0, set = 0;
  return { clock: { wall: () => Date.now() + slept + set, awake: () => performance.now() }, sleep(ms: number) { slept += ms; }, setClock(by: number) { set += by; } };
}

async function enrolledHost(options: { kind?: "organization" | "personal"; before?: (db: Database.Database) => void; members?: (keys: { arun: string; priya: string }) => Member[]; port?: (port: ScriptedPort) => void } = {}) {
  const kind = options.kind ?? "organization";
  const own = tempDir("zhd-"), dir = madeProfileRoot(path.join(own, "h")), repo = tempDir("zhd-repo-");
  cleanups.push(() => { for (const at of [own, repo]) fs.rmSync(at, { recursive: true, force: true }); });
  execFileSync("git", ["init", "-q", repo], { env: { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  fs.mkdirSync(path.join(dir, "runtime"), { mode: 0o700 });
  let key: KeyObject | null = null;
  const store: HostKeyStore = { kind: "protected", load: () => key, create: made => (key = made!) };
  const keys = { arun: generateDeviceKey().signer, priya: generateDeviceKey().signer };
  const devices = { arun: keys.arun.publicKey, priya: keys.priya.publicKey };
  const member = (accountId: string, name: string, key: string, change: Partial<Member> = {}): Member => ({
    accountId, name, role: "member", trusted: true, fullTerminal: false, git: null, devices: [key],
    projects: kind === "personal" ? [] : [{ projectId: WEB, revision: 1, capabilities: ALL, otherWorkspaces: true, workspaceLimit: null }], ...change,
  });
  const arun = member(ARUN, "Arun", devices.arun), priya = member(PRIYA, "Priya", devices.priya);

  const setup = openHostStateDb(path.join(dir, "host.db"), { bootId: randomUUID() });
  const hostKey = hostDeviceSigner(setup, store).publicKey;
  const plane = await loopbackDirectory({ hostId: HOST, profileId: PROFILE, hostKey }, {
    revision: 1, maxAgeMs: kind === "personal" ? null : DAY,
    machine: { machineId: MACHINE, kind, ownerId: kind === "personal" ? ARUN : ORG, trustedPeople: kind === "organization", offlineHistory: "prohibited" },
    projects: kind === "personal" ? [] : [{ projectId: WEB, name: "Web" }],
    members: options.members?.(devices) ?? (kind === "personal" ? [{ ...arun, trusted: false }] : [arun, priya]),
  });
  cleanups.push(() => plane.close());
  options.before?.(setup);
  new HostDirectoryStore(setup).enroll({ machineId: MACHINE, origin: plane.origin, trust: plane.trust, personalOwner: kind === "personal" ? ARUN : null }, Date.now());
  setup.close();

  const problems: DirectoryProblem[] = [], told: string[] = [];
  const port = new ScriptedPort(), at = computer();
  options.port?.(port);
  const serve = async () => {
    const services = await serveHost<HostServeProfile, ComposedHostServices>({
      openProfile: () => {
        const hostDb = openHostStateDb(path.join(dir, "host.db"), { bootId: randomUUID() });
        return { bootId: randomUUID(), layout: { root: dir, runtimeDir: path.join(dir, "runtime") }, hostDb, verify() {}, release: () => hostDb.close() };
      },
      installChatWorkspaceResolver: () => undefined,
      recoverWorkspaceLifecycles: async () => undefined,
      composeServices: opened => composeHostServices(opened, {
        hostId: HOST, profileId: PROFILE, deviceAdmission: { store }, now: at.clock.wall,
        createPort: (_repositories, emit) => { port.emit = emit; return port; },
        directory: { ask: askDirectoryAt(plane.origin), problem: reason => problems.push(reason), clock: at.clock, timing: { look: 50, held: 50 } },
      }),
    });
    cleanups.push(() => services.stop());
    services.services.controllers.onChange(id => told.push(id));
    return services;
  };
  const running = await serve();
  const { services } = running;
  services.repositories.approve("web", repo);
  if (kind === "organization") running.profile.hostDb.prepare("INSERT INTO host_repository_projects VALUES ('web', ?, 0)").run(WEB);
  const pair = (deviceKey: string) => {
    const grant = services.controllers.register({ deviceKey, displayName: "A Mac", repositories: { web: ALL } });
    return { hostId: HOST, profileId: PROFILE, controllerId: grant.controllerId, grantEpoch: grant.epoch };
  };
  return { ...running, running, keys, hostKey, port, plane, at, problems, told, serve, dir, arun, priya, devices, people: { arun: pair(devices.arun), priya: pair(devices.priya) }, pair };
}
type Host = Awaited<ReturnType<typeof enrolledHost>>;

const list = (host: Pick<Host, "services">, principal: RemotePrincipal) => host.services.adapter.read(principal, { principal, operation: "workspace.list" });
const run = (host: Pick<Host, "services">, principal: RemotePrincipal, name: string, destination: ReturnType<typeof repoDestination> | ReturnType<typeof workspaceDestination>, params: unknown) => {
  const sent = operation(principal, name, destination, params);
  return host.services.adapter.operate(principal, sent.request, sent.params);
};
async function workspaceOf(host: Host, principal: RemotePrincipal) {
  const made = await run(host, principal, "workspace.create", repoDestination("web"), {});
  if (!made.ok) throw new Error(made.reason);
  return (made.result as { workspaceId: string }).workspaceId;
}
async function turnOf(host: Host, principal: RemotePrincipal, workspaceId: string) {
  const chatId = randomUUID();
  await run(host, principal, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } });
  const started = await run(host, principal, "AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "go" });
  if (!started.ok) throw new Error(started.reason);
  return { chatId, turnId: (started.result as { turnId: string }).turnId };
}
const answered = (host: Host, revision = host.plane.facts.revision) => vi.waitFor(() =>
  expect(host.profile.hostDb.prepare("SELECT revision FROM host_directory").pluck().get()).toBe(revision), { timeout: 5_000, interval: 10 });

describe("an enrolled host", () => {
  it("answers nobody until its first directory, then each person as it says", async () => {
    const host = await enrolledHost();
    expect(await list(host, host.people.arun)).toEqual({ ok: false, reason: "directory-required" });
    expect(await run(host, host.people.arun, "workspace.create", repoDestination("web"), {})).toEqual({ ok: false, started: false, reason: "directory-required" });
    expect(host.profile.hostDb.prepare("SELECT count(*) FROM remote_receipts").pluck().get()).toBe(0);
    await answered(host);
    const workspaceId = await workspaceOf(host, host.people.arun);
    expect(await list(host, host.people.arun)).toMatchObject({ ok: true, result: { workspaces: [{ workspaceId }] } });
    expect(await list(host, host.people.priya)).toEqual({ ok: true, result: { workspaces: [] } });
    expect(host.profile.hostDb.prepare("SELECT creator_account, creator_controller, owner_account, visibility FROM remote_workspace_access").get())
      .toEqual({ creator_account: ARUN, creator_controller: host.people.arun.controllerId, owner_account: ARUN, visibility: "private" });
    expect(host.profile.hostDb.prepare("SELECT name FROM host_people ORDER BY name").pluck().all()).toEqual(["Arun", "Priya"]);
  });

  it("takes a removal while connected: it decides first, then devices are told, then turns end", async () => {
    const host = await enrolledHost();
    await answered(host);
    const { arun, priya } = host.people;
    const mine = await turnOf(host, arun, await workspaceOf(host, arun));
    const theirs = await turnOf(host, priya, await workspaceOf(host, priya));
    expect([host.arun, host.priya].map(({ accountId }) => host.services.adapter["deps"].access!.others!(accountId))).toEqual([true, true]);
    host.told.length = 0;
    const order: string[] = [];
    host.services.controllers.onChange(id => { order.push(`told ${host.services.adapter.hasTurnFor(id)}`); });
    const cancel = host.port.cancelTurn.bind(host.port);
    host.port.cancelTurn = async input => { order.push("ended"); return cancel(input); };
    const published = performance.now();
    host.plane.publish({ members: [host.arun] });
    await vi.waitFor(() => expect(host.port.cancels).toEqual([theirs.turnId]), { interval: 5 });
    expect(performance.now() - published).toBeLessThan(2_000);
    expect(order).toEqual(["told true", "ended"]);
    expect(host.told).toEqual([priya.controllerId]);
    expect(await list(host, priya)).toEqual({ ok: false, reason: "not-a-member" });
    expect(host.port.turns.get(mine.turnId)?.running).toBe(true);
    // Nobody else can use this computer any more.
    expect(host.services.adapter["deps"].access!.others!(host.arun.accountId)).toBe(false);
    expect(await list(host, arun)).toMatchObject({ ok: true });
  });

  it("moves no grant epoch, so a changed role leaves a running turn alone", async () => {
    const host = await enrolledHost();
    await answered(host);
    const { turnId } = await turnOf(host, host.people.priya, await workspaceOf(host, host.people.priya));
    host.plane.publish({ members: [host.arun, { ...host.priya, role: "admin" }] });
    await answered(host);
    expect(host.port.cancels).toEqual([]);
    expect(host.port.turns.get(turnId)?.running).toBe(true);
    host.plane.publish({ members: [host.arun, { ...host.priya, projects: [{ ...host.priya.projects[0]!, revision: 2, capabilities: ["read"] }] }] });
    await vi.waitFor(() => expect(host.port.cancels).toEqual([turnId]));
    expect(await list(host, host.people.priya)).toMatchObject({ ok: true, result: { workspaces: [{}] } });
  });

  it("starts no agent or terminal for someone not trusted, and leaves them their files", async () => {
    const host = await enrolledHost();
    host.plane.publish({ members: [host.arun, { ...host.priya, trusted: false }] });
    await answered(host);
    const workspaceId = await workspaceOf(host, host.people.priya), chatId = randomUUID();
    const refused = { ok: false, started: false, reason: "isolation-unavailable" };
    expect(await run(host, host.people.priya, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } })).toEqual(refused);
    expect(await run(host, host.people.priya, "AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "go" })).toEqual(refused);
    expect(await run(host, host.people.priya, "PTY_CREATE", workspaceDestination(workspaceId), { cols: 80, rows: 24 })).toEqual(refused);
    expect(host.port.starts).toBe(0);
    expect(host.profile.hostDb.prepare("SELECT count(*) FROM remote_receipts").pluck().get()).toBe(1);
    // Trusted from the next directory on, and until the one after.
    host.plane.publish({ members: [host.arun, host.priya] });
    await answered(host);
    const { turnId } = await turnOf(host, host.people.priya, workspaceId);
    host.plane.publish({ members: [host.arun, { ...host.priya, trusted: false }] });
    await vi.waitFor(() => expect(host.port.cancels).toEqual([turnId]));
  });

  it("opens the separated terminal for someone not trusted only where it is proved to keep people apart", async () => {
    const host = await enrolledHost();
    host.plane.publish({ members: [host.arun, { ...host.priya, trusted: false }] });
    await answered(host);
    const theirs = await workspaceOf(host, host.people.priya), mine = await workspaceOf(host, host.people.arun);
    const opened: string[] = [], stillAllowed: Array<() => boolean> = [];
    host.port.terminal = async (native, _repository, _scope, _command, authorized) => {
      if (authorized()) { opened.push(native); stillAllowed.push(authorized); }
      return { terminalId: randomUUID() };
    };
    const open = (principal: RemotePrincipal, id: string) => run(host, principal, "PTY_CREATE", workspaceDestination(id), { cols: 80, rows: 24 });
    host.port.terminalIsolation = () => "trusted";
    expect(await open(host.people.priya, theirs)).toEqual({ ok: false, started: false, reason: "isolation-unavailable" });
    expect(await open(host.people.arun, mine)).toMatchObject({ ok: true });
    host.port.terminalIsolation = () => "anyone";
    expect(await open(host.people.priya, theirs)).toMatchObject({ ok: true });
    expect(await open(host.people.priya, mine)).toEqual({ ok: false, started: false, reason: "unknown-workspace" });
    expect(opened).toHaveLength(2);
    // What an open terminal asks before each write and read, and every second between.
    expect(stillAllowed.map(ask => ask())).toEqual([true, true]);
    host.plane.publish({ members: [host.arun] });
    await vi.waitFor(() => expect(stillAllowed.map(ask => ask())).toEqual([true, false]), { timeout: 2_000, interval: 10 });
  });

  it("offers a full terminal by the person's level now, and says nothing of a device it wasn't told of", async () => {
    const host = await enrolledHost(), [mine, theirs, late] = [0, 1, 2].map(() => generateDeviceKey().signer.publicKey) as [string, string, string];
    await answered(host);
    const added = [mine, theirs, late].map(deviceKey =>
      host.services.controllers.register({ deviceKey, displayName: "A Mac", repositories: {}, organizationMachine: MACHINE, takesEmptyGrant: true }).controllerId);
    const offered = () => added.map(id => host.services.controllers.list().find(row => row.controllerId === id)?.offersFullTerminal);
    expect(offered()).toEqual([undefined, undefined, undefined]);
    host.plane.publish({ members: [{ ...host.arun, fullTerminal: true, devices: [mine] }, { ...host.priya, devices: [theirs] }] });
    await answered(host);
    expect(offered()).toEqual([true, false, undefined]);
    host.plane.publish({ members: [{ ...host.arun, devices: [mine] }] });
    await answered(host);
    expect(offered()).toEqual([false, undefined, undefined]);
  });

  it("follows a new signing key, and after a restart still knows which it follows", async () => {
    const host = await enrolledHost();
    await answered(host);
    host.plane.rotate();
    host.plane.publish({ members: [host.arun] });
    await answered(host);
    expect(host.profile.hostDb.prepare("SELECT key_sequence FROM host_directory").pluck().get()).toBe(2);
    await host.running.stop();
    const again = await host.serve();
    expect(await list(again, host.people.priya)).toEqual({ ok: false, reason: "not-a-member" });
    await vi.waitFor(() => expect(host.plane.asked.at(-1)?.keySequence).toBe(2));
    expect(host.problems).toEqual([]);
  });

  it("refuses an older directory, keeping the one it has", async () => {
    const host = await enrolledHost();
    await answered(host);
    host.plane.publish({ members: [host.arun] });
    await answered(host);
    // A control plane restored from a backup knows Priya again.
    host.plane.publish({ revision: 1, members: [host.arun, host.priya] });
    await vi.waitFor(() => expect(host.problems).toContain("older"), { timeout: 5_000 });
    expect(await list(host, host.people.priya)).toEqual({ ok: false, reason: "not-a-member" });
    expect(await list(host, host.people.arun)).toMatchObject({ ok: true });
  });

  it("asks for a device it was not told of yet, then lets it in", async () => {
    const host = await enrolledHost();
    await answered(host);
    const phone = generateDeviceKey().signer.publicKey, principal = host.pair(phone);
    expect(await list(host, principal)).toEqual({ ok: false, reason: "device-not-listed" });
    host.plane.publish({ members: [{ ...host.arun, devices: [...host.arun.devices, phone] }, host.priya] });
    await vi.waitFor(async () => expect(await list(host, principal)).toMatchObject({ ok: true }));
    host.plane.publish({ members: [host.arun, host.priya] });
    await vi.waitFor(async () => expect(await list(host, principal)).toEqual({ ok: false, reason: "not-a-member" }));
    // Paired long ago, before the host was enrolled or while Zeros was out of reach: it lost nothing, so its app must delete nothing.
    const waiting = host.pair(generateDeviceKey().signer.publicKey);
    host.at.sleep(12 * HOUR);
    expect(await list(host, waiting)).toEqual({ ok: false, reason: "device-not-listed" });
    await host.running.stop();
    const again = await host.serve();
    expect(await list(again, principal)).toEqual({ ok: false, reason: "not-a-member" });
    expect(await list(again, waiting)).toEqual({ ok: false, reason: "device-not-listed" });
  });
});

/** A device's own connection, through its key: what it hears is what its app would. */
async function connect(host: Host, who: "arun" | "priya", announce = ["authority"]) {
  const principal = host.people[who], client = await connectDevice(host.services.transport.socketPath!, host.keys[who], principal, host.hostKey, announce);
  cleanups.push(() => client.close());
  const frames = () => client.frames.filter(frame => frame.type === "access") as unknown as RemoteAccessFrame[];
  // A pipe on Windows brings the first one a moment after the welcome.
  if (process.platform === "win32") for (let look = 0; look < 50 && !frames().length; look++) await new Promise(done => setTimeout(done, 10));
  const moved = () => frames().flatMap(frame => [...frame.changed.map(row => ({ changed: row.workspaceId })), ...frame.removed.map(id => ({ removed: id }))]);
  const ask = (operation: string, workspaceId?: string, params?: object) =>
    client.call("read", { request: { principal, operation, ...(workspaceId ? { destination: workspaceDestination(workspaceId) } : {}), ...(params && { params }) } });
  const must = async (operation: string, workspaceId?: string, params?: object) => {
    const reply = await ask(operation, workspaceId, params);
    if (!reply.ok) throw new Error(reply.reason);
    return reply.result as never;
  };
  const read = must;
  const access = (workspaceId: string) => read("workspace.access", workspaceId) as Promise<RemoteWorkspaceAccess>;
  const change = (name: string, workspaceId: string, params: object) => client.call("operate", operation(principal, name, workspaceDestination(workspaceId), params)) as
    Promise<{ ok: boolean; reason?: string; error?: { code: string } }>;
  const share = async (workspaceId: string, visibility: "private" | "shared" | "project", accounts: string[] = []) =>
    change("workspace.share", workspaceId, { visibility, accounts, expectedRevision: (await access(workspaceId)).sharing!.revision });
  return { client, frames, moved, read, ask, must, access, change, share, listed: async () => ((await read("workspace.list")) as { workspaces: { workspaceId: string; access: { accessRevision: string } }[] }).workspaces };
}

async function terminalHost(kind: "organization" | "personal") {
  const host = await enrolledHost({ kind });
  const killed = vi.fn(() => performance.now());
  const pool = new HostTerminals(() => {
    let exit!: () => void;
    return { write() {}, resize() {}, onData() {}, onExit(cb) { exit = cb; }, kill() { killed(); exit(); } };
  });
  cleanups.push(() => pool.stop());
  host.port.terminalIsolation = () => "anyone";
  host.port.terminal = async (native, _repository, scope, command, authorized) => {
    if (command.operation === "PTY_CREATE") return pool.open(scope, native, command.params, authorized);
    if (command.operation === "PTY_LIST") return pool.list(scope, command.params);
    return pool.control(scope, command);
  };
  const terminalConnection = vi.fn((id: string, connected: boolean) => pool.connectionChanged(id, connected));
  Object.assign(host.port, { recheckTerminals: () => pool.recheck(), terminalConnection });
  await answered(host);
  const id = await workspaceOf(host, host.people.arun);
  const device = await connect(host, "arun");
  const open = () => device.change("PTY_CREATE", id, { cols: 80, rows: 24 });
  return { host, device, id, open, killed, terminalConnection };
}

describe("workspace terminals on an enrolled computer", () => {
  it("marks a device away only when its last admitted connection closes", async () => {
    const { host, device, terminalConnection } = await terminalHost("organization");
    const { controllerId } = host.people.arun;
    const second = await connect(host, "arun");
    device.client.close();
    await vi.waitFor(() => expect(host.services.transport.connected(controllerId)).toBe(1));
    expect(terminalConnection.mock.calls).toEqual([[controllerId, true]]);
    second.client.close();
    await vi.waitFor(() => expect(terminalConnection).toHaveBeenLastCalledWith(controllerId, false));
    await connect(host, "arun");
    expect(terminalConnection).toHaveBeenLastCalledWith(controllerId, true);
  });

  it("keeps the failed reply and four-entry list an older device understands", async () => {
    const { device, id, open, killed } = await terminalHost("organization");
    for (let i = 0; i < 4; i++) expect(await open()).toMatchObject({ ok: true });
    expect(await open()).toMatchObject({
      ok: false, reason: "failed",
      error: { code: "workspace-terminal-limit", message: "Four terminals are open in this workspace. Close one and try again." },
    });
    expect((await device.ask("PTY_LIST", id, {})).result).toEqual({ terminals: Array(4).fill({ terminalId: expect.any(String) }) });
    expect(killed).not.toHaveBeenCalled();
  });

  it.each(["permission revoked", "computer removed", "signed out"] as const)("ends the shell while its device is offline (%s)", async reason => {
    const { host, device, open, killed } = await terminalHost(reason === "signed out" ? "personal" : "organization");
    expect(await open()).toMatchObject({ ok: true });
    device.client.close();
    await vi.waitFor(() => expect(host.services.transport.connected(host.people.arun.controllerId)).toBe(0));
    expect(killed).not.toHaveBeenCalled();
    let received = Infinity;
    host.services.controllers.onChange(id => {
      if (id === host.people.arun.controllerId) received = Math.min(received, performance.now());
    });
    if (reason === "permission revoked") {
      const project = host.arun.projects[0]!;
      host.plane.publish({ members: [{ ...host.arun, projects: [{ ...project, revision: 2, capabilities: ALL.filter(c => c !== "terminal") }] }, host.priya] });
    } else if (reason === "computer removed") {
      host.plane.publish({ projects: [], members: [] });
    } else {
      host.plane.publish({ members: [{ ...host.plane.facts.members[0]!, devices: [] }] });
    }
    await answered(host);
    expect(Number.isFinite(received)).toBe(true);
    await vi.waitFor(() => expect(killed).toHaveBeenCalledTimes(1), { timeout: 1_500 });
    expect(killed.mock.results[0]!.value - received).toBeLessThanOrEqual(1_000);
  });
});

describe("what a device is told", () => {
  it("names the workspaces it was shown that it lost or sees anew, and nothing it never saw", async () => {
    const host = await enrolledHost();
    await answered(host);
    const shared = await workspaceOf(host, host.people.arun), hidden = await workspaceOf(host, host.people.arun);
    const arun = await connect(host, "arun"), priya = await connect(host, "priya");
    expect(priya.frames()).toMatchObject([{ account: { accountId: PRIYA, name: "Priya" }, machine: { kind: "organization", offlineHistory: "prohibited" }, changed: [], removed: [] }]);
    expect(priya.frames()[0]!.expiresInMs).toBeGreaterThan(DAY - 60_000);
    expect((await arun.share(shared, "shared", [PRIYA])).ok).toBe(true);
    const [row] = await priya.listed();
    expect(row).toMatchObject({ workspaceId: shared, access: { owner: { accountId: ARUN, name: "Arun" }, visibility: "shared" } });
    expect(row!.access.accessRevision).toBe((await priya.access(shared)).accessRevision);
    await arun.share(hidden, "shared", [PRIYA]);
    await arun.share(hidden, "private");
    await arun.share(shared, "private");
    await vi.waitFor(() => expect(priya.moved()).toEqual([{ removed: shared }]));
    expect(await priya.listed()).toEqual([]);
    await arun.share(shared, "shared", [PRIYA]);
    const again = (await priya.listed())[0]!.access.accessRevision;
    expect(again).not.toBe(row!.access.accessRevision);
    host.plane.publish({ members: [host.arun, { ...host.priya, projects: [{ ...host.priya.projects[0]!, revision: 2 }] }] });
    await vi.waitFor(() => expect(priya.moved()).toEqual([{ removed: shared }, { changed: shared }]));
    expect(arun.moved()).toEqual([]);
    host.plane.publish({ members: [host.arun] });
    await vi.waitFor(() => expect(priya.moved().at(-1)).toEqual({ removed: shared }));
    expect(priya.frames().at(-1)!.account).toBeNull();
  });

  it("tells only a workspace's owner, and only when asked, who they could share it with: names in its project and nothing else", async () => {
    const host = await enrolledHost();
    const project = host.priya.projects[0]!;
    const other = (accountId: string, name: string, projects: typeof host.priya.projects) => ({ ...host.priya, accountId, name, devices: [], projects });
    const elsewhere = randomUUID();
    const publish = (...members: typeof host.priya[]) => host.plane.publish({ projects: [...host.plane.facts.projects, { projectId: elsewhere, name: "Elsewhere" }].slice(0, 2), members });
    const people = [host.arun, host.priya, other(SAM, "Sam", [project]), other(randomUUID(), "Own only", [{ ...project, otherWorkspaces: false }]),
      other(randomUUID(), "No read", [{ ...project, capabilities: ["edit"] }]), other(randomUUID(), "Elsewhere", [{ ...project, projectId: elsewhere }])];
    publish(...people);
    await answered(host);
    const id = await workspaceOf(host, host.people.arun), arun = await connect(host, "arun"), priya = await connect(host, "priya");
    const asked = (who: typeof arun) => who.ask("workspace.access", id, { candidates: true });
    const { candidates, ...plain } = await arun.must("workspace.access", id, { candidates: true }) as RemoteWorkspaceAccess;
    expect(candidates).toEqual({ project: host.plane.facts.projects[0]!.name, people: [{ accountId: PRIYA, name: "Priya" }, { accountId: SAM, name: "Sam" }], cut: false });
    expect(plain).toEqual(await arun.access(id));
    expect(await asked(priya)).toMatchObject({ ok: false, reason: "unknown-workspace" });
    await arun.share(id, "project");
    expect(await asked(priya)).toMatchObject({ ok: false, reason: "owner-required" });
    expect(await arun.ask("workspace.access", id, { candidates: true, email: true })).toMatchObject({ ok: false, reason: "invalid-params" });

    publish(host.arun, host.priya, ...Array.from({ length: 198 }, (_, n) => other(randomUUID(), `P${n}`, [project])));
    await vi.waitFor(async () => expect(((await arun.must("workspace.access", id, { candidates: true })) as RemoteWorkspaceAccess).candidates!.people).toHaveLength(199));
    publish(host.arun, host.priya);
    await vi.waitFor(async () => expect(await arun.change("workspace.share", id, { visibility: "shared", accounts: [SAM], expectedRevision: (await arun.access(id)).sharing!.revision }))
      .toMatchObject({ ok: false, error: { code: "access-changed" } }));
  });

  it("hears of the GitHub repository its workspaces' owner names while it is connected, and keeps what it had", async () => {
    const host = await enrolledHost();
    await answered(host);
    const mine = await workspaceOf(host, host.people.arun), { repositories } = host.services;
    const arun = await connect(host, "arun"), priya = await connect(host, "priya");
    const { accessRevision, github } = await arun.access(mine);
    expect(github).toBeNull();
    repositories.confirmGithub(repositories.list()[0]!.repositoryId, "acme/web");
    await vi.waitFor(() => expect(arun.frames().flatMap(frame => frame.changed)).toEqual([{ workspaceId: mine, accessRevision }]));
    expect(await arun.access(mine)).toMatchObject({ github: "acme/web", accessRevision });
    await priya.listed();
    expect(priya.moved()).toEqual([]);
  });

  it("is told nothing moved while the host only can't tell who has access", async () => {
    const host = await enrolledHost();
    await answered(host);
    const mine = await workspaceOf(host, host.people.arun), arun = await connect(host, "arun");
    const before = (await arun.access(mine)).accessRevision;
    host.plane.reach(false);
    host.at.sleep(DAY);
    await vi.waitFor(() => expect(arun.frames().at(-1)).toMatchObject({ account: null, expiresInMs: 0 }));
    host.plane.reach(true);
    // Wake the host online so renewal doesn't depend on how far the offline requests backed off.
    host.at.sleep(HOUR);
    await vi.waitFor(() => expect(arun.frames().at(-1)!.expiresInMs).toBeGreaterThan(DAY - 60_000), { timeout: 5_000 });
    expect(arun.moved()).toEqual([]);
    expect((await arun.access(mine)).accessRevision).toBe(before);
  });

  it("hears how long it may now keep working each time the host proved its list again, though nothing changed", async () => {
    const host = await enrolledHost();
    await answered(host);
    const arun = await connect(host, "arun"), before = arun.frames().length;
    // The first list may arrive after the devices were paired, and names them.
    host.told.length = 0;
    host.at.sleep(2 * HOUR);
    await vi.waitFor(() => expect(arun.frames().length).toBeGreaterThan(before), { timeout: 5_000 });
    expect(arun.frames().at(-1)!.expiresInMs).toBeGreaterThan(DAY - 60_000);
    expect(host.told).not.toContain(host.people.arun.controllerId);
  });

  it("keeps the revision while only what it may do changes, or only someone else's access does", async () => {
    const host = await enrolledHost();
    host.plane.publish({ members: [host.arun, host.priya, { ...host.priya, accountId: SAM, name: "Sam", devices: [] }] });
    await answered(host);
    const id = await workspaceOf(host, host.people.arun), arun = await connect(host, "arun"), priya = await connect(host, "priya");
    await arun.share(id, "shared", [PRIYA]);
    const mine = (await arun.access(id)).accessRevision, theirs = (await priya.access(id)).accessRevision;
    host.profile.hostDb.prepare("INSERT INTO host_device_consents VALUES (?, 'full-terminal', 1, 0), (?, 'untracked-files', 1, 0)").run(host.people.arun.controllerId, host.people.arun.controllerId);
    await arun.share(id, "shared", [PRIYA, SAM]);
    host.plane.publish({ members: [{ ...host.arun, fullTerminal: true }, { ...host.priya, trusted: false }, { ...host.priya, accountId: SAM, name: "Sam", devices: [] }] });
    await answered(host);
    expect((await arun.access(id)).accessRevision).toBe(mine);
    expect((await priya.access(id)).accessRevision).toBe(theirs);
    expect(arun.moved()).toEqual([]);
    expect(priya.moved()).toEqual([]);
  });
});

describe("a running turn in a shared workspace", () => {
  it.each<[string, (host: Host, id: string, owner: Awaited<ReturnType<typeof connect>>) => unknown]>([
    ["off the organization", host => host.plane.publish({ members: [host.arun] })],
    ["without this device", host => host.plane.publish({ members: [host.arun, { ...host.priya, devices: [] }] })],
    ["off the project", host => host.plane.publish({ members: [host.arun, { ...host.priya, projects: [] }] })],
    ["left with only their own work", host => host.plane.publish({ members: [host.arun, { ...host.priya, projects: [{ ...host.priya.projects[0]!, revision: 2, otherWorkspaces: false }] }] })],
    ["no longer shared with", (_host, id, owner) => owner.share(id, "private")],
  ])("is heard live no longer by someone %s, nor from their old place, and goes on for its owner", async (_how, lose) => {
    const host = await enrolledHost();
    await answered(host);
    const id = await workspaceOf(host, host.people.arun), arun = await connect(host, "arun"), priya = await connect(host, "priya");
    await arun.share(id, "shared", [PRIYA]);
    for (const { client } of [arun, priya]) expect(await client.call("snapshot", {})).toMatchObject({ ok: true });
    const { turnId } = await turnOf(host, host.people.arun, id);
    host.port.text(turnId, "seen");
    const heard = (client: typeof arun.client) => client.events().flatMap(({ event }) => event.kind === "text" ? [event.text] : []);
    await vi.waitFor(() => expect(heard(priya.client)).toEqual(["seen"]));
    const { cursor } = priya.client.events().at(-1)!;

    const from = performance.now();
    await lose(host, id, arun);
    await vi.waitFor(() => expect(priya.moved().at(-1)).toEqual({ removed: id }), { interval: 10 });
    expect(performance.now() - from).toBeLessThan(2_000);
    host.port.text(turnId, "after");
    await vi.waitFor(() => expect(heard(arun.client)).toEqual(["seen", "after"]));
    expect(heard(priya.client)).toEqual(["seen"]);
    await priya.client.close();
    const back = await connect(host, "priya");
    await back.client.call("resume", { bootId: cursor.bootId, cursor });
    host.port.text(turnId, "later");
    await vi.waitFor(() => expect(heard(arun.client)).toContain("later"));
    expect(heard(back.client)).toEqual([]);
    expect(JSON.stringify(await back.client.call("snapshot", {}))).not.toContain(id);
    expect(host.port.turns.get(turnId)?.running).toBe(true);
  });
});

it("leaves the updater word in the profile when its organization turns updates by themselves off, and takes it back", async () => {
  const host = await enrolledHost(), off = () => fs.existsSync(path.join(host.dir, "updates-off")), machine = host.plane.facts.machine;
  // Its control plane answers in format 1 although it reads 2, as one from before format 2 does.
  await answered(host);
  expect(off()).toBe(false);
  host.plane.publish({ machine: { ...machine, automaticUpdates: false } });
  await answered(host);
  await vi.waitFor(() => expect(off()).toBe(true));
  // The answer it holds decides from its start on, before Zeros answers again.
  fs.rmSync(path.join(host.dir, "updates-off"));
  await host.running.stop();
  await host.serve();
  expect(off()).toBe(true);
  host.plane.publish({ machine });
  await vi.waitFor(() => expect(off()).toBe(false), { timeout: 5_000 });
});

describe("a workspace", () => {
  it("offers exactly what the host would then do", async () => {
    const host = await enrolledHost();
    await answered(host);
    const id = await workspaceOf(host, host.people.arun), arun = await connect(host, "arun");
    const may = async () => (await arun.access(id)).may;
    host.port.terminalIsolation = () => "anyone";
    expect(await may()).toMatchObject({ share: true, agents: true, terminal: "isolated", untrackedFiles: true });
    host.port.terminalIsolation = () => "none";
    expect(await may()).toMatchObject({ terminal: "none" });
    host.plane.publish({ members: [{ ...host.arun, fullTerminal: true }, host.priya] });
    await answered(host);
    expect(await may()).toMatchObject({ terminal: "none" });
    host.profile.hostDb.prepare("INSERT INTO host_device_consents VALUES (?, 'full-terminal', 1, 0), (?, 'untracked-files', 1, 0)").run(host.people.arun.controllerId, host.people.arun.controllerId);
    expect(await may()).toMatchObject({ terminal: "full", untrackedFiles: true });
    host.plane.publish({ members: [{ ...host.arun, fullTerminal: true }, { ...host.priya, trusted: false }] });
    await answered(host);
    await arun.share(id, "project");
    expect(await may()).toMatchObject({ terminal: "none", agents: true });
    host.plane.publish({ members: [{ ...host.arun, trusted: false }, host.priya] });
    await answered(host);
    expect(await may()).toMatchObject({ agents: false, terminal: "none" });
    expect((await may()).capabilities).not.toContain("run-agent");
  });

  it("ends what someone was running when its owner stops sharing, and only that", async () => {
    const host = await enrolledHost();
    await answered(host);
    const id = await workspaceOf(host, host.people.arun), other = await workspaceOf(host, host.people.priya), arun = await connect(host, "arun");
    await arun.share(id, "shared", [PRIYA]);
    const theirs = await turnOf(host, host.people.priya, id), elsewhere = await turnOf(host, host.people.priya, other);
    await arun.share(id, "private");
    await vi.waitFor(() => expect(host.port.cancels).toEqual([theirs.turnId]));
    expect(host.port.turns.get(elsewhere.turnId)?.running).toBe(true);
  });

  it("goes to someone else only by its owner's word, once, and to someone who could see it", async () => {
    const host = await enrolledHost();
    await answered(host);
    const id = await workspaceOf(host, host.people.arun), arun = await connect(host, "arun"), priya = await connect(host, "priya");
    const give = (by: typeof arun, change: object = {}) => by.change("workspace.reassign", id, { toAccountId: PRIYA, expectedOwnerAccountId: ARUN, expectedOwnerRevision: 1, ...change });
    expect(await give(priya)).toMatchObject({ ok: false, reason: "unknown-workspace" });
    await arun.share(id, "shared", [PRIYA]);
    expect(await give(priya)).toMatchObject({ ok: false, error: { code: "owner-required" } });
    for (const change of [{ expectedOwnerRevision: 2 }, { expectedOwnerAccountId: SAM }, { toAccountId: SAM }]) expect(await give(arun, change)).toMatchObject({ ok: false, error: { code: "access-changed" } });
    const running = await turnOf(host, host.people.arun, id);
    expect(await give(arun)).toMatchObject({ ok: true });
    expect((await priya.access(id)).sharing).toMatchObject({ creator: { accountId: ARUN }, owner: { accountId: PRIYA }, ownerRevision: 2, sharedWith: [] });
    await vi.waitFor(() => expect(host.port.cancels).toEqual([running.turnId]));
    expect(arun.moved().at(-1)).toEqual({ removed: id });
    expect(await give(arun)).toMatchObject({ ok: false, reason: "unknown-workspace" });
  });

  it("shared or given away with the reply lost, is changed once however often it is asked again", async () => {
    const host = await enrolledHost();
    await answered(host);
    const { arun, priya } = host.people, id = await workspaceOf(host, arun);
    const send = (sent: ReturnType<typeof operation>) => host.services.adapter.operate(arun, sent.request, sent.params);
    const row = () => host.profile.hostDb.prepare("SELECT owner_account AS owner, owner_revision AS given, revision FROM remote_workspace_access WHERE workspace_id = ?").get(id);
    const share = operation(arun, "workspace.share", workspaceDestination(id), { visibility: "shared", accounts: [PRIYA], expectedRevision: 1 });
    expect(await send(share)).toMatchObject({ ok: true });
    const shared = row();
    expect(await send(share)).toMatchObject({ ok: true, replayed: true });
    expect(row()).toEqual(shared);
    const give = operation(arun, "workspace.reassign", workspaceDestination(id), { toAccountId: PRIYA, expectedOwnerAccountId: ARUN, expectedOwnerRevision: 1 });
    expect(await send(give)).toMatchObject({ ok: true });
    const given = row();
    expect(given).toMatchObject({ owner: PRIYA, given: 2 });
    // It is no longer his to see, so he hears no more of it, and nothing moves again.
    const after = await send(give);
    expect(row()).toEqual(given);
    expect(await list(host, priya)).toMatchObject({ ok: true, result: { workspaces: [{ workspaceId: id }] } });
    expect(after).toMatchObject({ reason: "unknown-workspace" });
  });

  it("given away while its whole project sees it, moves nothing for anyone else", async () => {
    const host = await enrolledHost();
    const sam = { ...host.arun, accountId: SAM, name: "Sam", devices: [] };
    host.plane.publish({ members: [host.arun, host.priya, sam] });
    await answered(host);
    const id = await workspaceOf(host, host.people.arun), arun = await connect(host, "arun"), priya = await connect(host, "priya");
    await arun.share(id, "project");
    const before = (await priya.access(id)).accessRevision;
    expect(await arun.change("workspace.reassign", id, { toAccountId: SAM, expectedOwnerAccountId: ARUN, expectedOwnerRevision: 1 })).toMatchObject({ ok: true });
    expect((await priya.access(id)).sharing).toMatchObject({ owner: { accountId: SAM }, visibility: "project" });
    expect((await priya.access(id)).accessRevision).toBe(before);
    expect(priya.moved()).toEqual([]);
  });

  it("closed to its project and opened again, is seen anew", async () => {
    const host = await enrolledHost();
    await answered(host);
    const id = await workspaceOf(host, host.people.arun), arun = await connect(host, "arun"), priya = await connect(host, "priya");
    await arun.share(id, "project");
    const before = (await priya.access(id)).accessRevision;
    await arun.share(id, "private");
    await arun.share(id, "project");
    expect((await priya.access(id)).accessRevision).not.toBe(before);
  });

  it("is not made or received past the number its owner may have in that project", async () => {
    const host = await enrolledHost();
    const limit = (member: Member, workspaceLimit: number | null): Member => ({ ...member, projects: member.projects.map(project => ({ ...project, workspaceLimit })) });
    host.plane.publish({ members: [host.arun, limit(host.priya, 1)] });
    await answered(host);
    const { arun, priya } = host.people, create = () => run(host, priya, "workspace.create", repoDestination("web"), {});
    const both = await Promise.all([create(), create()]);
    expect(both.filter(reply => reply.ok)).toHaveLength(1);
    expect(both.find(reply => !reply.ok)).toMatchObject({ reason: "failed", error: { code: "workspace-limit" } });
    expect(host.port.workspaces.size).toBe(1);
    const mine = await workspaceOf(host, arun);
    await workspaceOf(host, arun);
    expect(await run(host, arun, "workspace.reassign", workspaceDestination(mine), { toAccountId: PRIYA, expectedOwnerAccountId: ARUN, expectedOwnerRevision: 1 }))
      .toMatchObject({ error: { code: "workspace-limit" } });
    const { workspaceId } = both.find(reply => reply.ok)!.result as { workspaceId: string };
    host.services.admin.workspaces?.retire(workspaceId, 1);
    host.profile.hostDb.prepare("INSERT OR IGNORE INTO remote_workspace_retirements (workspace_id, retired_at) VALUES (?, 0)").run(workspaceId);
    expect((await create()).ok).toBe(true);
  });

  it("made just before the host died belongs to who asked for it, and to nobody else", async () => {
    const host = await enrolledHost();
    await answered(host);
    const { arun, priya } = host.people;
    const make = host.port.createWorkspace.bind(host.port);
    let release = () => {};
    const dead = new Promise<void>(resolve => { release = resolve; });
    host.port.createWorkspace = async input => { await make(input); await dead; throw new Error("the host died"); };
    const asked = operation(arun, "workspace.create", repoDestination("web"), {});
    void host.services.adapter.operate(arun, asked.request, asked.params).catch(() => undefined);
    await vi.waitFor(() => expect(host.port.workspaces.size).toBe(1));
    await host.services.transport.stop();
    const again = await host.serve();
    cleanups.push(release);
    expect(await again.services.adapter.operate(arun, asked.request, asked.params)).toEqual({ ok: false, reason: "outcome-unknown" });
    const mine = await list(again, arun);
    expect(mine).toMatchObject({ ok: true, result: { workspaces: [{ access: { owner: { accountId: ARUN }, visibility: "private" } }] } });
    expect(await list(again, priya)).toEqual({ ok: true, result: { workspaces: [] } });
    expect(host.port.workspaces.size).toBe(1);
  });

  it("says who may still run agents there by the list alone, whichever app of theirs is paired", async () => {
    const host = await enrolledHost();
    await answered(host);
    const access = host.services.adapter["deps"].access!, id = await workspaceOf(host, host.people.arun), binding = host.services.adapter["trustedBinding"](id)!, arun = await connect(host, "arun");
    const may = () => [access.mayRunAgents!(ARUN, "web", binding), access.mayRunAgents!(PRIYA, "web", binding), access.mayRunAgents!(PRIYA, "web", null)];
    expect([may(), access.mayRunAgents!(randomUUID(), "web", null)]).toEqual([[true, false, true], false]);
    await arun.share(id, "shared", [PRIYA]);
    host.services.controllers.revoke(host.people.priya.controllerId);
    expect(may()).toEqual([true, true, true]);
    const [project] = host.priya.projects;
    for (const [change, says] of [[{ projects: [{ ...project!, revision: 2, capabilities: ALL.filter(name => name !== "create-workspace") }] }, [true, true, false]], [{ trusted: false }, [true, false, false]], [{ projects: [] }, [true, false, false]]] as const) {
      host.plane.publish({ members: [host.arun, { ...host.priya, ...change } as Member] });
      await answered(host);
      expect(may(), JSON.stringify(change)).toEqual(says);
    }
    const own = await enrolledHost({ kind: "personal" });
    await answered(own);
    expect([ARUN, PRIYA].map(person => own.services.adapter["deps"].access!.mayRunAgents!(person, "web", null))).toEqual([true, false]);
  });

  it("is no longer shared with someone who lost the project, even once they have it again", async () => {
    const host = await enrolledHost();
    await answered(host);
    const id = await workspaceOf(host, host.people.arun), arun = await connect(host, "arun");
    await arun.share(id, "shared", [PRIYA]);
    host.plane.publish({ members: [host.arun, { ...host.priya, projects: [] }] });
    await answered(host);
    host.plane.publish({ members: [host.arun, host.priya] });
    await answered(host);
    expect(await list(host, host.people.priya)).toEqual({ ok: true, result: { workspaces: [] } });
    expect((await arun.access(id)).sharing).toMatchObject({ visibility: "private", sharedWith: [] });
  });
});

it("lets only an administrator change the agent sign-ins everyone here uses", async () => {
  const host = await enrolledHost();
  host.plane.publish({ members: [{ ...host.arun, role: "admin" }, host.priya] });
  await answered(host);
  const signIns: string[] = [];
  host.port.terminalIsolation = () => "anyone";
  Object.assign(host.port, { signIn: async (_native: string, _repository: string, scope: { controllerId: string }) => { signIns.push(scope.controllerId); return { terminalId: randomUUID() }; } });
  for (const [who, allowed] of [["priya", false], ["arun", true]] as const) {
    const principal = host.people[who], id = await workspaceOf(host, principal);
    const reply = await run(host, principal, "AGENT_SIGN_IN", workspaceDestination(id), { provider: "claude", cols: 80, rows: 24 });
    if (allowed) expect(reply).toMatchObject({ ok: true });
    else expect(reply).toMatchObject({ ok: false, error: { code: "sign-in-administrators-only" } });
  }
  expect(signIns).toEqual([host.people.arun.controllerId]);
});

it("tells an update that the person pressed for from one that only their app asked for", async () => {
  const own = await enrolledHost({ kind: "personal" }), start = vi.fn(() => ({ version: "0.4.2" })), follow = vi.fn(() => ({ version: "0.4.2" }));
  await answered(own);
  Object.assign(own.services.adapter["deps"], { update: { start, follow } });
  for (const params of [{}, { byItself: true }]) expect(await run(own, own.people.arun, "hostUpdate.start", { kind: "host", hostId: HOST }, params)).toMatchObject({ ok: true });
  expect([start.mock.calls.length, follow.mock.calls.length]).toEqual([1, 1]);
});

it("gives the app on the computer itself only what its person may see", async () => {
  const host = await enrolledHost();
  await answered(host);
  const hidden = await workspaceOf(host, host.people.arun);
  const key = generateDeviceKey().signer.publicKey, opened = host.services.pairings!.open({ controllerKey: key, controllerName: "This Mac", comparisonCode: () => "ABC123" }, () => undefined);
  if (!opened.ok) throw new Error(opened.reason);
  host.services.pairings!.confirm(opened.pairingId);
  const attached = host.services.admin.desktop!.attach({ pairingId: opened.pairingId, controllerKey: key, account: PRIYA });
  if (!attached.ok) throw new Error(attached.reason);
  const app = { hostId: HOST, profileId: PROFILE, controllerId: attached.controllerId, grantEpoch: host.services.controllers.grant(attached.controllerId)!.epoch };
  expect(host.services.controllers.grant(app.controllerId)!.repositories).toHaveProperty("web");
  expect(await list(host, app)).toEqual({ ok: false, reason: "device-not-listed" });
  host.plane.publish({ members: [host.arun, { ...host.priya, devices: [...host.priya.devices, key] }] });
  await answered(host);
  expect(await list(host, app)).toEqual({ ok: true, result: { workspaces: [] } });
  expect(await run(host, app, "chats.upsert", workspaceDestination(hidden), { chat: { chatId: randomUUID() } })).toEqual({ ok: false, started: false, reason: "unknown-workspace" });
});

it("tells only an administrator when someone last signed an agent in", async () => {
  const host = await enrolledHost();
  host.plane.publish({ members: [{ ...host.arun, role: "admin" }, host.priya] });
  await answered(host);
  const codex = { provider: "codex", installed: null, runtime: null, signIn: "unavailable", allowed: true, unavailable: ["not-installed"] };
  const lastSignIn = { outcome: "signed-in", at: 1 };
  Object.assign(host.port, { listAgents: async () => ({ checkedAt: 1, agents: [{ ...codex, lastSignIn }] }) });
  const agents = (principal: RemotePrincipal) => host.services.adapter.read(principal, { principal, operation: "agents.list", params: {} });
  expect(await agents(host.people.arun)).toEqual({ ok: true, result: { checkedAt: 1, agents: [{ ...codex, lastSignIn }] } });
  expect(await agents(host.people.priya)).toEqual({ ok: true, result: { checkedAt: 1, agents: [codex] } });
});

it("answers a device that doesn't speak of people only that it must update", async () => {
  const host = await enrolledHost();
  await answered(host);
  const id = await workspaceOf(host, host.people.arun), arun = await connect(host, "arun", []), principal = host.people.arun;
  const old = { ok: false, reason: "update-required" };
  for (const read of [{ operation: "workspace.list" }, { operation: "agents.list" }, { operation: "chats.list", destination: workspaceDestination(id) }])
    expect(await arun.client.call("read", { request: { principal, ...read } })).toEqual(old);
  for (const asked of ["snapshot", "pending", "resume"] as const) expect(await arun.client.call(asked, {})).toEqual(old);
  const sent = operation(principal, "chats.upsert", workspaceDestination(id), { chat: { chatId: randomUUID() } });
  expect(await arun.client.call("operate", sent)).toEqual(old);
  expect(await arun.client.call("status", sent)).toEqual(old);
  expect(arun.frames()).toEqual([]);
});

describe("a host that can't ask", () => {
  it("renews on the ordinary retry after losing the connection twice without sleeping", async () => {
    vi.useFakeTimers();
    const attempts: number[] = [], answers: number[] = [];
    let online = true;
    const requests = new DirectoryRequests({
      look() {}, save() {}, pause() {}, question: () => ({}) as never,
      take() { answers.push(performance.now()); return { ok: true, changed: true, fresh: true }; },
    }, async () => {
      attempts.push(performance.now());
      if (!online) throw new Error("offline");
      return {};
    });
    try {
      requests.start();
      await vi.advanceTimersByTimeAsync(0);
      online = false;
      await vi.advanceTimersToNextTimerAsync();
      const lost = performance.now();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(attempts).toEqual([0, lost, lost + 3_000]);
      online = true;
      await vi.advanceTimersByTimeAsync(9_000);
      expect(attempts).toEqual([0, lost, lost + 3_000, lost + 12_000]);
      expect(answers).toEqual([0, lost + 12_000]);
    } finally { await requests.stop(); vi.useRealTimers(); }
  });

  it("is over its limit at its first check after sleeping, ends its turns, and goes on with the next answer", async () => {
    const host = await enrolledHost();
    await answered(host);
    const { arun, priya } = host.people;
    const workspaceId = await workspaceOf(host, arun);
    const { turnId } = await turnOf(host, arun, workspaceId);
    host.plane.reach(false);
    host.at.sleep(DAY);
    expect(await list(host, arun)).toEqual({ ok: false, reason: "directory-expired" });
    expect(await list(host, priya)).toEqual({ ok: false, reason: "directory-expired" });
    expect(host.services.adapter.eventAllowed(arun, { kind: "transcript", hostId: HOST, profileId: PROFILE, repositoryId: "web" }, workspaceId)).toBe(false);
    await vi.waitFor(() => expect(host.port.cancels).toEqual([turnId]));
    expect(host.services.controllers.list().map(grant => [grant.epoch, grant.revokedAt])).toEqual([[1, undefined], [1, undefined]]);
    host.told.length = 0;
    host.plane.reach(true);
    await vi.waitFor(async () => expect(await list(host, arun)).toMatchObject({ ok: true, result: { workspaces: [{}] } }), { timeout: 5_000 });
    expect(host.told.sort()).toEqual([arun.controllerId, priya.controllerId].sort());
  });

  it("lets nobody in while Zeros has paused connections, also after a restart it can't reach Zeros in, and goes on with the same devices", async () => {
    const host = await enrolledHost({ kind: "personal" });
    await answered(host);
    const { arun } = host.people, workspaceId = await workspaceOf(host, arun);
    const { turnId } = await turnOf(host, arun, workspaceId);
    const paused = { ok: false, reason: "remote-access-paused" };
    host.told.length = 0;
    host.plane.pause(true);
    await vi.waitFor(() => expect(host.port.cancels).toEqual([turnId]), { timeout: 2_000, interval: 10 });
    expect(await list(host, arun)).toEqual(paused);
    expect(await run(host, arun, "workspace.create", repoDestination("web"), {})).toMatchObject({ ...paused, started: false });
    expect(host.told.sort()).toEqual([arun.controllerId, host.people.priya.controllerId].sort());
    expect(host.problems).toEqual(["paused"]);

    await host.running.stop();
    host.plane.reach(false);
    const again = await host.serve();
    expect(await list(again, arun)).toEqual(paused);
    await vi.waitFor(() => expect(host.problems).toContain("not-answered"));
    expect(await list(again, arun)).toEqual(paused);
    host.plane.pause(false);
    host.plane.reach(true);
    await vi.waitFor(async () => expect(await list(again, arun)).toMatchObject({ ok: true, result: { workspaces: [{ workspaceId }] } }), { timeout: 5_000 });
    expect(again.services.controllers.list().map(grant => [grant.epoch, grant.revokedAt])).toEqual([[1, undefined], [1, undefined]]);
    await again.stop();
    const last = await host.serve();
    expect(await list(last, arun)).toMatchObject({ ok: true });
  });

  it("says nothing of a person while Zeros has paused connections, neither to a device that was there nor to one that tries again", async () => {
    const host = await enrolledHost();
    await answered(host);
    const before = await connect(host, "arun"), named = [{ account: { accountId: ARUN }, machine: { kind: "organization" } }];
    expect(before.frames()).toMatchObject(named);
    host.plane.pause(true);
    await vi.waitFor(() => expect(host.problems).toEqual(["paused"]), { timeout: 2_000, interval: 10 });
    // An app takes an organization's computer that names nobody for one that its person was removed from.
    const again = await connect(host, "arun");
    expect(await again.ask("workspace.list")).toEqual({ ok: false, reason: "remote-access-paused" });
    expect([before.frames().slice(1), again.frames()]).toEqual([[], []]);
    host.plane.pause(false);
    await host.running.stop();
    const last = await host.serve();
    await vi.waitFor(async () => expect((await connect({ ...host, services: last.services }, "arun")).frames()).toMatchObject(named), { timeout: 5_000 });
  });

  it("asks at once after waking, instead of waiting for the question it had open", async () => {
    const host = await enrolledHost();
    await answered(host);
    await vi.waitFor(() => expect(host.plane.asked.at(-1)?.after).toBe(1));
    const before = host.plane.asked.length;
    host.at.sleep(2 * DAY);
    await vi.waitFor(async () => expect(await list(host, host.people.arun)).toMatchObject({ ok: true }), { timeout: 2_000, interval: 10 });
    expect(host.plane.asked.slice(before)[0]).toMatchObject({ after: null });
  });

  it("was off past its limit, or can't tell how long: refuses everyone until it is answered", async () => {
    const host = await enrolledHost();
    await answered(host);
    await host.running.stop();
    host.plane.reach(false);
    for (const change of [() => host.at.sleep(DAY), () => host.at.setClock(-2 * DAY)]) {
      change();
      const again = await host.serve();
      expect(await list(again, host.people.arun)).toEqual({ ok: false, reason: "directory-expired" });
      await again.stop();
    }
    host.plane.reach(true);
    const last = await host.serve();
    await vi.waitFor(async () => expect(await list(last, host.people.arun)).toMatchObject({ ok: true }), { timeout: 5_000 });
  });

  it("keeps ageing while it only hears that nothing changed, and asks for a fresh copy within the hour", async () => {
    const host = await enrolledHost();
    await answered(host);
    await vi.waitFor(() => expect(host.plane.asked.at(-1)?.after).toBe(1));
    const count = host.plane.asked.length;
    host.at.setClock(59 * 60_000 - 10_000);
    await vi.waitFor(() => expect(host.plane.asked.length).toBeGreaterThan(count));
    const saved = () => host.profile.hostDb.prepare("SELECT age_ms FROM host_directory").pluck().get() as number;
    expect(host.plane.asked.at(-1)?.after).toBe(1);
    host.at.setClock(2 * 60_000);
    await vi.waitFor(() => expect(host.plane.asked.at(-1)?.after).toBe(null));
    await vi.waitFor(() => expect(saved()).toBeLessThan(5_000));
  });
});

describe("an answer", () => {
  function open(machineId = MACHINE) {
    const dir = tempDir("zhd-");
    const db = openHostStateDb(path.join(dir, "host.db"), { bootId: randomUUID() });
    cleanups.push(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const issuer = directorySigner([{ sequence: 1, secret: randomBytes(32) }]);
    const signer = generateDeviceKey().signer, phone = generateDeviceKey().signer.publicKey, at = computer();
    new HostDirectoryStore(db).enroll({ machineId, origin: "https://zeros.example", trust: { sequence: 1, key: issuer.publicKey }, personalOwner: null }, 0);
    const directory = HostDirectory.open({
      db, signer, identity: { hostId: HOST, profileId: PROFILE }, clock: at.clock,
      devices: { activeControllerIds: () => ["phone"], deviceKey: () => phone },
    })!;
    const answer = (nonce: string, revision = 1) => ({ state: "directory", keys: [], directory: issuer.sign({
      format: 1, audience: { hostId: HOST, profileId: PROFILE, hostKey: signer.publicKey }, revision, nonce, issuedAt: 0, maxAgeMs: DAY,
      machine: { machineId: MACHINE, kind: "organization", ownerId: ORG, trustedPeople: true, offlineHistory: "prohibited" }, projects: [],
      members: [{ accountId: ARUN, name: "Arun", role: "member", trusted: false, fullTerminal: false, git: null, devices: [phone], projects: [] }],
    }) });
    return { directory, answer, at, db };
  }

  it("is as old as its question, however late it arrives", () => {
    const { directory, answer, at } = open();
    const question = directory.question();
    at.sleep(DAY);
    expect(directory.take(answer(question.nonce), question)).toEqual({ ok: true, changed: true, fresh: true });
    expect(directory.refusal("phone")).toBe("directory-expired");
  });

  it("that nothing changed proves nothing", () => {
    const { directory, answer, at } = open();
    const question = directory.question();
    directory.take(answer(question.nonce), question);
    at.sleep(DAY - HOUR);
    expect(directory.refusal("phone")).toBe(null);
    expect(directory.take({ state: "unchanged" }, directory.question())).toEqual({ ok: true, changed: false, fresh: false });
    at.sleep(HOUR);
    expect(directory.refusal("phone")).toBe("directory-expired");
  });

  it("that Zeros paused connections decides at once, and only a directory signed after it ends that", () => {
    const { directory, answer, db } = open(), saved = () => db.prepare("SELECT paused_at IS NOT NULL FROM host_directory").pluck().get();
    const question = directory.question();
    directory.take(answer(question.nonce), question);
    db.exec("CREATE TRIGGER full BEFORE UPDATE OF paused_at ON host_directory BEGIN SELECT RAISE(ABORT, 'Disk full'); END");
    expect(() => directory.pause()).toThrow("Disk full");
    expect(directory.refusal("phone")).toBe("remote-access-paused");
    db.exec("DROP TRIGGER full");
    directory.pause();
    expect(saved()).toBe(1);
    expect(directory.take({ state: "unchanged" }, directory.question())).toMatchObject({ ok: true, fresh: false });
    expect(directory.take(answer(question.nonce), directory.question())).toEqual({ ok: false, reason: "not-fresh" });
    expect(directory.refusal("phone")).toBe("remote-access-paused");
    const next = directory.question();
    expect(JSON.parse(next.signed.payload)).toMatchObject({ after: null });
    expect(directory.take(answer(next.nonce), next)).toEqual({ ok: true, changed: false, fresh: true });
    expect([directory.refusal("phone"), saved()]).toEqual([null, 0]);
  });

  it("older than what it holds makes the next question say what that is, so a restored control plane can pass it", () => {
    const { directory, answer, at } = open();
    const first = directory.question();
    directory.take(answer(first.nonce, 7), first);
    at.sleep(2 * HOUR);
    const asked = () => { const question = directory.question(); return { question, after: (JSON.parse(question.signed.payload) as { after: number | null }).after }; };
    const stale = asked();
    expect(stale.after).toBe(null);
    expect(directory.take(answer(stale.question.nonce, 3), stale.question)).toEqual({ ok: false, reason: "older" });
    const next = asked();
    expect(next.after).toBe(7);
    expect(directory.take(answer(next.question.nonce, 8), next.question)).toMatchObject({ ok: true, fresh: true });
  });

  it("about another machine is refused, though it is signed for this host", () => {
    const { directory, answer } = open(randomUUID());
    const question = directory.question();
    expect(directory.take(answer(question.nonce), question)).toEqual({ ok: false, reason: "wrong-host" });
    expect(directory.refusal("phone")).toBe("directory-required");
  });
});

describe("a 503", () => {
  const PAUSED = JSON.stringify({ error: { code: "remote-access-paused", message: "Words of its own." } });
  const asked = (status: number, body: string) => askDirectoryAt("https://zeros.example", { fetcher: async () => new Response(body, { status }) })({} as never, new AbortController().signal);

  it("is a pause only where it says so", async () => {
    await expect(asked(503, PAUSED)).rejects.toMatchObject({ status: 503, paused: true });
    for (const [status, body] of [[503, ""], [503, "<html>"], [503, JSON.stringify({ error: { code: "unavailable" } })], [503, PAUSED + " ".repeat(8_192)], [403, PAUSED]] as const)
      await expect(asked(status, body)).rejects.toMatchObject({ status, paused: false });
  });

  it("asks every half minute while connections are paused, and lets a host from before the word keep its list and go on asking", async () => {
    vi.useFakeTimers();
    try {
      for (const known of [true, false]) {
        let asks = 0;
        const pause = vi.fn(), problems: DirectoryProblem[] = [];
        const requests = new DirectoryRequests({ look: () => undefined, save: () => undefined, pause, take: () => ({ ok: true, changed: false, fresh: true }), question: () => ({}) as never },
          async () => { asks++; throw new DirectoryNotAnswered(503, known); }, { problem: reason => problems.push(reason) });
        requests.start();
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(asks).toBeGreaterThan(15);
        expect(asks).toBeLessThan(30);
        expect(pause).toHaveBeenCalledTimes(known ? asks : 0);
        expect(problems).toEqual([known ? "paused" : "refused"]);
        await requests.stop();
      }
    } finally { vi.useRealTimers(); }
  });
});

// A Dev preview answers 410 while its lease is being renewed.
it.each([403, 410])("asks at least every five minutes while it is refused with %i, so a removal is not an hour late afterwards", async status => {
  vi.useFakeTimers();
  try {
    let asked = 0, refused = true;
    const requests = new DirectoryRequests({ look: () => undefined, save: () => undefined, pause: () => undefined, take: () => ({ ok: true, changed: false, fresh: true }), question: () => ({}) as never },
      async () => { asked++; if (refused) throw new DirectoryNotAnswered(status); return {}; }, { random: () => 1 });
    requests.start();
    await vi.advanceTimersByTimeAsync(2.5 * HOUR);
    refused = false;
    const before = asked;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(asked).toBeGreaterThan(before);
    expect(before).toBeLessThan(40);
    await requests.stop();
  } finally { vi.useRealTimers(); }
});

describe("what a person lets agents from elsewhere start", () => {
  const SHOP = randomUUID();
  const project = (projectId: string, revision = 1): Member["projects"][number] => ({ projectId, revision, capabilities: ALL, otherWorkspaces: true, workspaceLimit: null });
  /** Repositories `web` and `api` are in one project, `shop` in another. */
  async function chosenHost(kind: "organization" | "personal" = "organization") {
    const host = await enrolledHost({ kind }), { hostDb } = host.profile, all = { web: ALL, api: ALL, shop: ALL };
    for (const id of ["api", "shop"]) {
      const repo = tempDir("zhd-repo-");
      cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true }));
      execFileSync("git", ["init", "-q", repo], { env: { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      host.services.repositories.approve(id, repo);
      if (kind === "organization") hostDb.prepare("INSERT INTO host_repository_projects VALUES (?, ?, 0)").run(id, id === "api" ? WEB : SHOP);
    }
    const people = Object.fromEntries((["arun", "priya"] as const).map(who => {
      const grant = host.services.controllers.regrant(host.people[who].controllerId, { repositories: all });
      return [who, { ...host.people[who], grantEpoch: grant.epoch }];
    })) as Host["people"];
    const members = (arun: Partial<Member> = {}) => [{ ...host.arun, projects: [project(WEB), project(SHOP)], ...arun }, host.priya];
    if (kind === "organization") host.plane.publish({ projects: [{ projectId: WEB, name: "Web" }, { projectId: SHOP, name: "Shop" }], members: members() });
    await answered(host);
    const place = { kind: "host", hostId: HOST } as const;
    const show = async (principal = people.arun) => {
      const read = await host.services.adapter.read(principal, { principal, operation: "hostAutomation.show", destination: place });
      if (!read.ok) throw new Error(read.reason);
      return read.result as HostAutomation;
    };
    const choose = async (setting: RemoteAutomation, principal = people.arun) => {
      const sent = operation(principal, "hostAutomation.set", place as never, { setting });
      expect(await host.services.adapter.operate(principal, sent.request, sent.params)).toEqual({ ok: true, result: { saved: true } });
    };
    const lead = { at: "computer", computerId: randomUUID(), workspaceId: "ws", chatId: "lead" } as const;
    /** What the host answers to new work in this repository. */
    const hand = async (repositoryId: string, who: "arun" | "priya" = "arun") => {
      const handover: AgentHandover = { version: 1, handoverId: randomUUID(), sentBy: "agent", startedBy: { accountId: who === "arun" ? ARUN : PRIYA, name: null, chat: lead },
        from: { chat: lead, title: null, depth: 0, mode: "ask" }, handOns: 1, personAt: Date.now(), text: "Look at the tests",
        to: { kind: "new-chat", at: { at: "computer", computerId: HOST }, projectId: repositoryId, workspace: { kind: "new", name: null, baseBranch: null }, provider: "claude", model: null, effort: null, name: null, mode: "ask" } };
      const answer = await run(host, people[who], "agent.handoverApart", repoDestination(repositoryId), { handover, agreed: false });
      const state = answer.ok ? (answer.result as { state: string }).state : answer.reason;
      return state === "queued" || state === "started" ? "yes" : state;
    };
    return { ...host, people, members, show, choose, hand };
  }
  const always = (...projects: { projectId: string; revision: number | null }[]): RemoteAutomation => ({ agents: "always", cloud: false, computers: false, projects });

  it("covers every repository of a chosen project and no other, for that person alone", async () => {
    const host = await chosenHost();
    expect(await host.show()).toEqual({ setting: null, kind: "projects", administrator: "allowed", fromServer: false, fromComputers: true,
      projects: [{ projectId: WEB, revision: 1, name: "Web" }, { projectId: SHOP, revision: 1, name: "Shop" }] });
    await host.choose(always({ projectId: WEB, revision: 1 }));
    expect([await host.hand("web"), await host.hand("api"), await host.hand("shop"), await host.hand("web", "priya")]).toEqual(["yes", "yes", "ask", "ask"]);
    // A repository that belongs to another project now follows that one.
    host.profile.hostDb.prepare("UPDATE host_repository_projects SET project_id = ? WHERE repository_id = 'api'").run(SHOP);
    expect([await host.hand("web"), await host.hand("api")]).toEqual(["yes", "ask"]);
  });

  it("asks again in a project that was lost and given back, and says so", async () => {
    const host = await chosenHost();
    await host.choose(always({ projectId: WEB, revision: 1 }, { projectId: SHOP, revision: 1 }));
    host.plane.publish({ members: host.members({ projects: [project(SHOP)] }) }); await answered(host);
    expect((await host.show()).setting).toEqual(always({ projectId: SHOP, revision: 1 }));
    host.plane.publish({ members: host.members({ projects: [project(WEB, 2), project(SHOP, 2)] }) }); await answered(host);
    expect([(await host.show()).setting, await host.hand("web"), await host.hand("shop")]).toEqual([{ agents: "ask" }, "ask", "ask"]);
  });

  it("keeps the choice of somebody whose devices the list doesn't name for a time, and lets nothing in meanwhile", async () => {
    const host = await chosenHost(), choice = always({ projectId: WEB, revision: 1 });
    await host.choose(choice);
    host.plane.publish({ members: host.members({ devices: [] }) }); await answered(host);
    expect(await host.hand("web")).not.toBe("yes");
    host.plane.publish({ members: host.members() }); await answered(host);
    expect([(await host.show()).setting, await host.hand("web")]).toEqual([choice, "yes"]);
  });

  it("forgets the choice of somebody who was taken off the computer", async () => {
    const host = await chosenHost();
    await host.choose({ agents: "disabled" });
    expect(await host.hand("web")).toBe("refused");
    const modes = host.profile.hostDb.prepare("SELECT account_id FROM host_person_modes ORDER BY account_id").pluck();
    for (const account of [ARUN, PRIYA]) host.profile.hostDb.prepare("INSERT INTO host_person_modes VALUES (?, 'claude', 'auto')").run(account);
    host.plane.publish({ members: [host.priya] }); await answered(host);
    expect(modes.all()).toEqual([PRIYA]);
    host.plane.publish({ members: host.members() }); await answered(host);
    expect([(await host.show()).setting, await host.hand("web")]).toEqual([null, "ask"]);
  });

  it("lets an administrator end it for everybody at once, over every choice, and opens nothing by allowing it", async () => {
    vi.mocked(hostTurnLimits).mockReturnValueOnce({ running: 2, open: 4 });
    const host = await chosenHost(), { machine } = host.plane.facts;
    await host.choose(always({ projectId: WEB, revision: 1 }));
    // Both of the turns that may run at once, and one that waits behind them.
    expect([await host.hand("web"), await host.hand("web"), await host.hand("web")]).toEqual(["yes", "yes", "yes"]);
    const states = () => host.profile.hostDb.prepare("SELECT state FROM host_prompt_states ORDER BY state").pluck().all();
    await vi.waitFor(() => expect(states()).toEqual(["queued", "running", "running"]));
    host.plane.publish({ machine: { ...machine, agentsFromElsewhere: false } }); await answered(host);
    await vi.waitFor(() => expect(states()).toEqual(["dropped", "running", "running"]));
    expect([await host.hand("web"), await host.hand("web", "priya"), (await host.show()).administrator]).toEqual(["refused", "refused", "disabled"]);
    host.plane.publish({ machine: { ...machine, agentsFromElsewhere: true } }); await answered(host);
    expect([(await host.show()).setting, (await host.show()).administrator]).toEqual([always({ projectId: WEB, revision: 1 }), "allowed"]);
    expect([await host.hand("web"), await host.hand("shop"), await host.hand("web", "priya")]).toEqual(["yes", "ask", "ask"]);
  });

  it("tells who lost access, and keeps asking as before, when what waits here from agents can't be ended", async () => {
    const host = await chosenHost(), { machine } = host.plane.facts, said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    cleanups.push(() => said.mockRestore());
    expect(await host.hand("web", "priya")).toBe("ask");
    host.profile.hostDb.exec("CREATE TRIGGER unwritable BEFORE DELETE ON host_handovers BEGIN SELECT raise(ABORT, 'full'); END");
    const renewed = vi.spyOn(host.services.transport, "accessRenewed");
    host.told.length = 0;
    host.plane.publish({ machine: { ...machine, agentsFromElsewhere: false }, members: [host.priya] }); await answered(host);
    // Within the turn that took the list, not at the next look at the clocks.
    expect([host.told, renewed.mock.calls.length > 0, host.problems]).toEqual([expect.arrayContaining([host.people.arun.controllerId]), true, []]);
    expect(await host.hand("web", "priya")).toBe("refused");
    expect(said.mock.calls.map(([line]) => line)).toEqual(["This host could not end what waits here from agents elsewhere. Check its free space and permissions."]);
  });

  it("names the repositories of a computer that has no projects, and forgets the choice when it leaves Zeros", async () => {
    const host = await chosenHost("personal");
    Object.assign(host.port, { repositoryName: (id: string) => id === "shop" ? null : `The ${id}` });
    const shown = await host.show();
    expect([shown.kind, shown.projects.map(({ projectId, revision, name }) => [projectId, revision, name])]).toEqual(["repositories", [["web", null, "The web"], ["api", null, "The api"], ["shop", null, "shop"]]]);
    await host.choose(always({ projectId: "api", revision: null }));
    expect([await host.hand("api"), await host.hand("web")]).toEqual(["yes", "ask"]);
    new HostDirectoryStore(host.profile.hostDb).release(Date.now());
    expect(host.profile.hostDb.prepare("SELECT count(*) FROM host_automation").pluck().get()).toBe(0);
  });
});

describe("a personal machine", () => {
  it("keeps personal projects bound to the same device, owner, machine and workspace restriction across restart", async () => {
    const host = await enrolledHost({ kind: "personal" });
    await answered(host);
    const { controllers, repositories } = host.services;
    const other = generateDeviceKey().signer.publicKey;
    host.plane.publish({ members: [{ ...host.plane.facts.members[0]!, devices: [host.devices.arun, other] }] });
    await answered(host);
    const device = controllers.register({ deviceKey: other, displayName: "Phone", repositories: { web: ["read"] }, ownWorkspaces: true });
    const id = device.controllerId;
    controllers.personalProjects(id, { preview: controllers.personalProjects(id).preview, capabilities: ["read"] });
    const repo = tempDir("zhd-owned-");
    cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", repo]);
    repositories.approve("notes", repo);
    expect(controllers.grant(host.people.arun.controllerId)?.repositories).not.toHaveProperty("notes");
    await host.running.stop();
    const restarted = await host.serve();
    const grants = restarted.services.controllers;
    const extra = () => grants.grant(id)?.repositories.notes;
    expect(extra()).toEqual(["read"]);
    expect(grants.list().find(row => row.controllerId === id)?.ownWorkspaces).toBe(true);
    const db = restarted.profile.hostDb;
    for (const [column, original] of [["machine_id", MACHINE], ["owner_id", ARUN]]) {
      db.prepare(`UPDATE host_personal_projects SET ${column} = ?`).run(randomUUID());
      expect(extra()).toBeUndefined();
      db.prepare(`UPDATE host_personal_projects SET ${column} = ?`).run(original);
      expect(extra()).toEqual(["read"]);
    }
    db.prepare("UPDATE host_personal_projects SET capabilities = ?").run(JSON.stringify(["read", "edit"]));
    expect(extra()).toBeUndefined();
    new HostDirectoryStore(db).release(Date.now());
    expect(db.prepare("SELECT 1 FROM host_personal_projects").get()).toBeUndefined();
  });

  it("previews all personal projects before accepting a yes on the host, preserving narrower grants", async () => {
    const host = await enrolledHost({ kind: "personal" });
    await answered(host);
    const { controllers, repositories } = host.services;
    for (const name of ["notes", "private"]) {
      const repo = tempDir("zhd-personal-");
      cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true }));
      execFileSync("git", ["init", "-q", repo]);
      repositories.approve(name, repo);
    }
    const id = host.people.arun.controllerId;
    controllers.regrant(id, { repositories: { web: ALL, private: ["read"] } });
    const channel = new HostAdminChannel({ profileRoot: host.dir, runtimeDir: host.profile.layout.runtimeDir,
      admin: host.services.admin, status: () => { throw new Error("Unexpected status"); } });
    await channel.start();
    cleanups.push(() => channel.stop());
    const output: string[] = [];
    const command = (args: string[], answer = "") => runHostCli(["devices", "projects", id, "--profile", host.dir, ...args], {
      io: { out: line => output.push(line), err: line => output.push(line) },
      prompt: async () => {
        expect(output.join(" ")).toContain("notes");
        expect(output.join(" ")).toContain("later");
        expect(controllers.grant(id)?.repositories).not.toHaveProperty("notes");
        return answer;
      },
    });
    const enable = ["--all-personal", "--grant", "read,edit"];
    expect(await command(enable, "no")).not.toBe(0);
    expect(controllers.grant(id)?.repositories).not.toHaveProperty("notes");
    expect(await command(enable, "yes")).toBe(0);
    expect(controllers.grant(id)?.repositories).toEqual({ web: ALL, private: ["read"], notes: ["read", "edit"] });
    controllers.regrant(id, { repositories: { web: ALL, private: ["read", "create-workspace"] } });
    expect(controllers.grant(id)?.repositories).toEqual({ web: ALL, private: ["read", "create-workspace"], notes: ["read", "edit"] });
    expect(await command([])).toBe(0);
    const checkLists = async (enabled: boolean) => {
      for (const [cli, args] of [[runDeviceCli, ["devices"]], [runHostCli, ["grants", "list"]]] as const) {
        let list = "";
        const io = { out: (line: string) => { list = line; }, err: () => {} };
        expect(await cli([...args, "--profile", host.dir], { io })).toBe(0);
        expect(list.split("\n").find(line => line.startsWith(id))?.includes("all personal projects, now and later (read, edit)")).toBe(enabled);
        expect(await cli([...args, "--profile", host.dir, "--json"], { io })).toBe(0);
        const grants = JSON.parse(list).grants;
        expect(grants.find((g: { controllerId: string }) => g.controllerId === id).allPersonalProjects)
          .toEqual(enabled ? ["read", "edit"] : undefined);
        expect(grants.filter((g: { allPersonalProjects?: unknown }) => g.allPersonalProjects)).toHaveLength(enabled ? 1 : 0);
      }
    };
    await checkLists(true);
    expect(await command(["--selected"])).toBe(0);
    await checkLists(false);
    expect(controllers.grant(id)?.repositories).toEqual({ web: ALL, private: ["read", "create-workspace"] });
    expect(await command(enable, "yes")).toBe(0);
    controllers.regrant(id, { repositories: { web: ["read"] } });
    expect(controllers.personalProjects(id).capabilities).toBeNull();
    controllers.regrant(id, { repositories: { web: ALL } });
    expect(controllers.grant(id)?.repositories).toEqual({ web: ALL });
  });

  it("limits all personal projects to the owner's listed device and ends only the turns it added", async () => {
    const host = await enrolledHost({ kind: "personal" });
    await answered(host);
    const { controllers, repositories } = host.services;
    const principal = host.people.arun, id = principal.controllerId;
    const approve = (name: string) => {
      const repo = tempDir("zhd-project-");
      cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true }));
      execFileSync("git", ["init", "-q", repo]);
      repositories.approve(name, repo);
    };
    approve("notes");
    const preview = controllers.personalProjects(id);
    expect(preview).toMatchObject({ covered: ["notes"], selected: ["web"], capabilities: null });
    expect(() => controllers.personalProjects(host.people.priya.controllerId)).toThrow(/listed/);
    approve("later");
    expect(() => controllers.personalProjects(id, { preview: preview.preview, capabilities: ALL })).toThrow(/changed/);
    expect(controllers.grant(id)?.repositories).toEqual({ web: ALL });
    controllers.personalProjects(id, { preview: controllers.personalProjects(id).preview, capabilities: ALL });
    approve("new");
    expect(controllers.grant(id)).toMatchObject({ epoch: 1, repositories: { web: ALL, notes: ALL, later: ALL, new: ALL } });
    expect(controllers.grant(host.people.priya.controllerId)?.repositories).toEqual({ web: ALL });
    const existing = await turnOf(host, principal, await workspaceOf(host, principal));
    const made = await run(host, principal, "workspace.create", repoDestination("new"), {});
    if (!made.ok) throw new Error(made.reason);
    const extra = await turnOf(host, principal, (made.result as { workspaceId: string }).workspaceId);
    controllers.personalProjects(id, null);
    await vi.waitFor(() => expect(host.port.cancels).toEqual([extra.turnId]));
    expect(host.port.turns.get(existing.turnId)?.running).toBe(true);
    expect(controllers.grant(id)).toMatchObject({ epoch: 1, repositories: { web: ALL } });
    expect(controllers.grant(id)?.repositories).toEqual({ web: ALL });
  });

  it("rejects all personal projects on an organization machine", async () => {
    const host = await enrolledHost();
    await answered(host);
    expect(() => host.services.controllers.personalProjects(host.people.arun.controllerId)).toThrow(/organization/);
  });

  it("never expands a pairing, and keeps all personal projects while the list names no device, without any access meanwhile", async () => {
    const host = await enrolledHost({ kind: "personal" });
    await answered(host);
    const { controllers, repositories } = host.services, id = host.people.arun.controllerId;
    controllers.regrant(id, { repositories: { web: ["read"] } });
    const preview = controllers.personalProjects(id).preview;
    expect(() => controllers.personalProjects(id, { preview, capabilities: ["read", "edit"] })).toThrow(/pairing/);
    controllers.personalProjects(id, { preview, capabilities: ["read"] });
    const repo = tempDir("zhd-later-");
    cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", repo]);
    repositories.approve("notes", repo);
    expect(controllers.grant(id)?.repositories).toEqual({ web: ["read"], notes: ["read"] });
    const saved = () => host.profile.hostDb.prepare("SELECT count(*) FROM host_personal_projects").pluck().get();
    const members = host.plane.facts.members;
    host.plane.publish({ members: [{ ...members[0]!, devices: [] }] });
    await answered(host);
    expect(saved()).toBe(1);
    expect(controllers.grant(id)?.repositories).toEqual({ web: ["read"] });
    expect(() => controllers.personalProjects(id)).toThrow(/listed/);
    host.plane.publish({ members });
    await answered(host);
    expect(controllers.grant(id)?.repositories).toEqual({ web: ["read"], notes: ["read"] });
    controllers.revoke(id);
    expect(saved()).toBe(0);
  });

  it.each<[string, Pick<RemoteDirectory["machine"], "kind" | "ownerId">]>([
    ["somebody else", { kind: "personal", ownerId: PRIYA }],
    ["an organization", { kind: "organization", ownerId: ORG }],
  ])("ends all personal projects for good once the computer is listed for %s", async (_, owned) => {
    const host = await enrolledHost({ kind: "personal" });
    await answered(host);
    const { controllers } = host.services, id = host.people.arun.controllerId, { machine, members } = host.plane.facts;
    controllers.personalProjects(id, { preview: controllers.personalProjects(id).preview, capabilities: ["read"] });
    host.plane.publish({ maxAgeMs: owned.kind === "personal" ? null : DAY, machine: { ...machine, ...owned }, members: [{ ...members[0]!, ...(owned.kind === "personal" && { accountId: owned.ownerId }) }] });
    await answered(host);
    host.plane.publish({ maxAgeMs: null, machine, members });
    await answered(host);
    expect(controllers.personalProjects(id).capabilities).toBeNull();
  });

  it("gives its owner every workspace it had, for all their devices, and never runs out", async () => {
    const earlier = randomUUID();
    const host = await enrolledHost({
      kind: "personal",
      before: db => db.prepare(`INSERT INTO remote_workspace_bindings (workspace_id, host_id, profile_id, repository_id, native_workspace_id, generation, created_at, updated_at)
        VALUES (?, ?, ?, 'web', 'ws_abc123-old', 1, 0, 0)`).run(earlier, HOST, PROFILE),
    });
    host.port.workspaces.set("ws_abc123-old", { repositoryId: "web" });
    await answered(host);
    const made = await workspaceOf(host, host.people.arun);
    const seen = async () => ((await list(host, host.people.arun)) as { result: { workspaces: { workspaceId: string }[] } }).result.workspaces.map(row => row.workspaceId).sort();
    expect(await seen()).toEqual([earlier, made].sort());
    expect(await list(host, host.people.priya)).toEqual({ ok: false, reason: "device-not-listed" });
    const { turnId } = await turnOf(host, host.people.arun, made);
    host.plane.reach(false);
    host.at.sleep(400 * DAY);
    expect(await seen()).toHaveLength(2);
    expect(host.port.turns.get(turnId)?.running).toBe(true);
  });

  it("still gives a device no more than its own grant", async () => {
    const host = await enrolledHost({ kind: "personal" });
    await answered(host);
    const workspaceId = await workspaceOf(host, host.people.arun);
    host.services.controllers.regrant(host.people.arun.controllerId, { repositories: { web: ["read"] } });
    const grant = host.services.controllers.grant(host.people.arun.controllerId)!;
    const principal = { ...host.people.arun, grantEpoch: grant.epoch };
    expect(await run(host, principal, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId: randomUUID() } })).toMatchObject({ ok: false });
  });
});

it("withdraws both machine sign-ins, their links and last outcome on demotion", async () => {
  const host = await enrolledHost();
  host.plane.publish({ members: [{ ...host.arun, role: "admin" }, host.priya] });
  await answered(host);
  const principal = host.people.arun, destination = workspaceDestination(await workspaceOf(host, principal));
  const signInId = randomUUID(), allowed: (() => boolean)[] = [];
  const signInLinkState = vi.fn(() => ({ state: "checking" }));
  const agent = { provider: "codex", installed: null, runtime: null, signIn: "unavailable", allowed: true, unavailable: ["not-installed"] };
  const lastSignIn = { outcome: "signed-out", at: 1 };
  host.port.terminalIsolation = () => "anyone";
  Object.assign(host.port, {
    listAgents: async () => ({ checkedAt: 1, agents: [{ ...agent, lastSignIn }] }),
    signIn: async (...args: [unknown, unknown, unknown, unknown, () => boolean]) => {
      allowed.push(args[4]);
      return { terminalId: randomUUID() };
    },
    signInLink: async (...args: [unknown, unknown, unknown, unknown, () => boolean]) => {
      allowed.push(args[4]);
      return { signInId, expiresAt: Date.now() + 60_000 };
    },
    signInLinkState,
  });
  const agents = () => host.services.adapter.read(principal, { principal, operation: "agents.list", params: {} });
  const state = () => host.services.adapter.read(principal, { principal, destination, operation: "agents.signIn", params: { signInId } });
  expect(await agents()).toMatchObject({ result: { agents: [{ lastSignIn }] } });
  expect(await run(host, principal, "AGENT_SIGN_IN", destination, { provider: "codex", cols: 80, rows: 24 })).toMatchObject({ ok: true });
  expect(await run(host, principal, "AGENT_SIGN_IN_LINK", destination, { provider: "codex" })).toMatchObject({ ok: true });
  expect(await state()).toMatchObject({ ok: true });
  expect(allowed.map(check => check())).toEqual([true, true]);
  host.plane.publish({ members: [host.arun, host.priya] });
  await answered(host);
  expect.soft(allowed.map(check => check())).toEqual([false, false]);
  expect.soft(await state()).toMatchObject({ ok: false, reason: "capability-not-granted" });
  expect.soft(signInLinkState).toHaveBeenCalledOnce();
  expect.soft(await agents()).toEqual({ ok: true, result: { checkedAt: 1, agents: [agent] } });
  for (const [operation, params] of [["AGENT_SIGN_IN_LINK", { provider: "codex" }], ["AGENT_SIGN_IN_CANCEL", { signInId }]] as const)
    expect(await run(host, principal, operation, destination, params)).toMatchObject({ error: { code: "sign-in-administrators-only" } });
});

it.each(["personal", "organization"] as const)("allows agent choices and the login's own terminal without shell access (%s)", async kind => {
  const host = await enrolledHost({ kind });
  if (kind === "organization") host.plane.publish({ members: [{ ...host.arun, role: "admin" }, host.priya] });
  await answered(host);
  const principal = host.people.arun, id = await workspaceOf(host, principal), destination = workspaceDestination(id);
  const { chatId } = await turnOf(host, principal, id);
  const terminalId = randomUUID(), signInId = randomUUID();
  const check = (...args: unknown[]) => expect((args.at(-1) as () => boolean)()).toBe(true);
  const choice = async (...args: unknown[]) => { check((args.at(-1) as { authorize: () => boolean }).authorize); return "saved"; };
  Object.assign(host.port, {
    setChatMode: choice, setChatModel: choice,
    signIn: async (...args: unknown[]) => { check(...args); return { terminalId }; },
    signInEnded: (id: string) => id === terminalId ? Promise.resolve() : null,
    signInLink: async (...args: unknown[]) => { check(...args); return { signInId, expiresAt: Date.now() + 60_000 }; },
    signInLinkState: () => ({ state: "checking" }),
    cancelSignInLink: () => true,
    terminal: async (...args: unknown[]) => {
      check(...args);
      const command = args[3] as { operation: string; params: { terminalId: string } };
      expect(command.params.terminalId).toBe(terminalId);
      return command.operation === "PTY_LIST" ? { terminalId, output: "", next: 0, gap: false } : { terminalId };
    },
  });
  const size = { cols: 80, rows: 24 };
  const read = (operation: string, params: object) => host.services.adapter.read(principal, { principal, destination, operation, params });
  for (const [operation, params] of [
    ["AGENT_SET_MODE", { chatId, modeId: "plan" }], ["AGENT_SET_MODEL", { chatId, modelId: "next" }],
    ["AGENT_SIGN_IN", { provider: "codex", ...size }], ["PTY_WRITE", { terminalId, data: "x" }],
    ["PTY_RESIZE", { terminalId, ...size }], ["PTY_KILL", { terminalId }],
    ["AGENT_SIGN_IN_LINK", { provider: "codex" }], ["AGENT_SIGN_IN_CANCEL", { signInId }],
  ] as const) expect.soft(await run(host, principal, operation, destination, params), operation).toMatchObject({ ok: true });
  expect.soft(await read("PTY_LIST", { terminalId })).toMatchObject({ ok: true });
  expect.soft(await read("agents.signIn", { signInId })).toMatchObject({ ok: true });
  expect(await read("PTY_LIST", {})).toMatchObject({ ok: false });
  expect(await run(host, principal, "PTY_WRITE", destination, { terminalId: randomUUID(), data: "x" })).toMatchObject({ ok: false });
  expect(await run(host, principal, "PTY_CREATE", destination, size)).toMatchObject({ ok: false, reason: "isolation-unavailable" });
});

it("does not look up every placed repository for every text fragment on a directory-only device", async () => {
  const host = await enrolledHost();
  await answered(host);
  const { controllers } = host.services, db = host.profile.hostDb;
  const workspace = await workspaceOf(host, host.people.arun);
  const { turnId } = await turnOf(host, host.people.arun, workspace);
  const members = Array.from({ length: 10 }, () => ({ ...host.priya, accountId: randomUUID(), devices: [generateDeviceKey().signer.publicKey] }));
  host.plane.publish({ members: [host.arun, ...members] });
  await answered(host);
  const devices = members.map(person => controllers.register({ organizationMachine: MACHINE, takesEmptyGrant: true,
    deviceKey: person.devices[0]!, displayName: "Mac", repositories: {} }));
  const add = db.prepare("INSERT INTO host_repositories (repository_id, root, git_dir, git_dev, git_ino, approved_at) VALUES (?, ?, ?, '1', ?, 1)");
  const store = new HostDirectoryStore(db);
  for (let n = 1; n < 20; n++) {
    const id = "repo-" + n;
    add.run(id, "/" + id, "/" + id + "/.git", String(n));
    store.place(id, WEB, Date.now());
  }
  const sql = vi.spyOn(db, "prepare");
  try {
    const reads = () => sql.mock.calls.filter(([text]) => /FROM host_repositor(?:ies|y_projects)/i.test(text)).length;
    expect(controllers.activeControllerIds()).toContain(devices[0]!.controllerId);
    const enumerated = reads();
    sql.mockClear();
    expect(Object.keys(controllers.grant(devices[0]!.controllerId)!.repositories)).toHaveLength(20);
    const single = reads();
    sql.mockClear();
    host.port.text(turnId, "one piece");
    expect({ enumerated, single }).toEqual({ enumerated: 0, single: 1 });
    expect(reads()).toBeGreaterThanOrEqual(devices.length);
    expect(reads()).toBeLessThan(100);
  } finally { sql.mockRestore(); }
  db.prepare("UPDATE host_repositories SET retired_at = 2 WHERE repository_id = 'repo-1'").run();
  expect(controllers.grant(devices[0]!.controllerId)!.repositories).not.toHaveProperty("repo-1");
});

it("refuses a clone permission without turning off a device's organization projects", async () => {
  const host = await enrolledHost();
  await answered(host);
  const key = generateDeviceKey().signer.publicKey;
  host.plane.publish({ members: [{ ...host.arun, devices: [...host.arun.devices, key] }] });
  await answered(host);
  const { controllers } = host.services;
  const { controllerId } = controllers.register({ organizationMachine: MACHINE, takesEmptyGrant: true, deviceKey: key, displayName: "Mac", repositories: {} });
  const original = controllers.grant(controllerId);
  expect(original?.repositories).toEqual({ web: ALL });
  expect(() => controllers.allowPreparation(controllerId, { sources: ["https://example.test/web"], capabilities: ["read", "create-workspace"] }))
    .toThrow(/organization/);
  expect(controllers.withdrawPreparation(controllerId)).toEqual(original);
  expect(controllers.grant(controllerId)).toEqual(original);
});

describe("agents on the computer itself", () => {
  const here = { kind: "host" as const, hostId: HOST };
  /** The real list, sign-ins and rules over one made-up Codex and a home of its own. */
  function withAgents(host: Host, home = tempDir("zeros-agents-"), install?: typeof installHostAgent, zeros: { launcher?: string; path?: string } = {}) {
    const file = path.join(home, ".local", "bin", "codex"), ptys: { typed: string[]; exit(): void }[] = [];
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
    fs.writeFileSync(file, "#!/bin/sh\necho codex-cli 0.179.0\n", { mode: 0o755 });
    const inventory = new HostAgentInventory({ home, homes: () => ({ CODEX_HOME: home }), searchPath: async () => zeros.path ?? "", managed: () => undefined, signIn: async () => "signed-out",
      search: async name => ({ filename: name === "codex" ? file : null, untrusted: false }),
      policy: async () => ({ allowed: Object.fromEntries((await readForbiddenAgents(home)).map(name => [name, false])) }) });
    const links: { stop(): void }[] = [];
    const signIns = new HostSignIns(inventory, {
      platform: "linux", verify: () => {}, log: () => {},
      spawn: (): SignInPty => {
        let exit = (_code: number) => {};
        const typed: string[] = [];
        ptys.push({ typed, exit: () => exit(0) });
        return { write: data => { typed.push(data); }, resize: () => {}, kill: () => queueMicrotask(() => exit(-1)), onData: () => {}, onExit: cb => { exit = cb; } };
      },
      links: { codex: () => {
        let stop!: () => void;
        const over = new Promise<void>(done => { stop = done; });
        links.push({ stop });
        return { link: Promise.resolve({ provider: "codex", url: "https://auth.openai.com/codex/device", code: "ABCD-EFGH" }), ended: over.then(() => ({ failure: null })), stop };
      } },
    });
    const installs = new HostInstalls(inventory, { install, log: () => {}, now: () => 7 });
    cleanups.push(() => signIns.stop(), () => installs.stop());
    Object.assign(host.port, { hostAgents: new HostAgents(inventory, signIns, installs, zeros.launcher ?? null), signInEnded: (id: string) => signIns.ended(id) });
    const as = (principal: RemotePrincipal) => ({
      read: (name: string, params: object = {}) => host.services.adapter.read(principal, { principal, destination: here, operation: name, params }) as Promise<any>,
      change: (name: string, params: object) => run(host, principal, name, here as never, params) as Promise<any>,
      codex: async () => (await as(principal).read("hostAgents.list")).result?.agents.find((row: { provider: string }) => row.provider === "codex"),
    });
    return { home, as, ptys };
  }
  const administered = async (kind: "organization" | "personal" = "organization") => {
    const host = await enrolledHost({ kind });
    if (kind === "organization") host.plane.publish({ members: [{ ...host.arun, role: "admin" }, host.priya] });
    await answered(host);
    return host;
  };
  const size = { cols: 80, rows: 24 };

  // Its Codex is a shell script.
  posixOnly("lets an administrator sign one in with no workspace, and shows everyone else nothing", async () => {
    const host = await administered(), { as } = withAgents(host), arun = as(host.people.arun), priya = as(host.people.priya);
    expect(await list(host, host.people.arun)).toMatchObject({ result: { workspaces: [] } });
    expect(await arun.codex()).toMatchObject({ allowed: true, offered: true, ways: ["link", "terminal"], signIn: "signed-out", unavailable: ["signed-out"], runtime: { version: "0.179.0" } });
    const started = await arun.change("hostAgents.signInLink", { provider: "codex" });
    expect(started).toMatchObject({ ok: true });
    const { signInId } = started.result;
    await vi.waitFor(async () => expect((await arun.read("hostAgents.signInState", { signInId })).result).toMatchObject({ state: "waiting", link: { code: "ABCD-EFGH" } }));
    expect((await arun.codex()).signingIn).toEqual({ by: "this-device", signInId });
    for (const [name, params] of [["hostAgents.list", {}], ["hostAgents.signInState", { signInId }]] as const)
      expect(await priya.read(name, params)).toEqual({ ok: false, reason: "capability-not-granted" });
    for (const [name, params] of [["hostAgents.signIn", { provider: "claude", ...size }], ["hostAgents.signInCancel", { signInId }], ["hostAgents.allow", { provider: "codex", allowed: false }]] as const)
      expect(await priya.change(name, params)).toMatchObject({ ok: false, reason: "capability-not-granted" });
    expect(await arun.change("hostAgents.signInCancel", { signInId })).toMatchObject({ result: { cancelled: true } });
  });

  it("installs an agent once for whoever asks, shows both administrators how far it is, and tells an app that doesn't ask nothing of it", async () => {
    const host = await administered();
    host.plane.publish({ members: [{ ...host.arun, role: "admin" }, { ...host.priya, role: "admin" }] });
    await answered(host);
    let finish!: (failure?: InstallFailure) => void, count!: (percent: number | null) => void;
    const signals: AbortSignal[] = [], install = vi.fn(async (_provider: string, { signal, progress }: Parameters<typeof installHostAgent>[1]) => {
      signals.push(signal!);
      count = progress!;
      await new Promise<void>((done, fail) => {
        finish = failure => failure ? fail(new AgentInstallError(failure)) : done();
        signal!.addEventListener("abort", () => fail(new AgentInstallError("cancelled")));
      });
      return { release: agentReleases("claude")[0], replaced: null } as never;
    });
    const { as } = withAgents(host, undefined, install as never), arun = as(host.people.arun), priya = as(host.people.priya);
    const row = async (who: typeof arun, provider = "claude") => (await who.read("hostAgents.list", { installs: true })).result.agents.find((agent: { provider: string }) => agent.provider === provider);
    expect(await row(arun)).toMatchObject({ installable: agentReleases("claude")[0]!.version });
    expect(await row(arun, "antigravity")).toMatchObject({ installable: null });
    expect(await arun.change("hostAgents.install", { provider: "claude" })).toMatchObject({ ok: true, result: { provider: "claude" } });
    expect(await priya.change("hostAgents.install", { provider: "claude" })).toMatchObject({ ok: true });
    expect(install).toHaveBeenCalledTimes(1);
    count(42);
    for (const who of [arun, priya]) expect((await row(who)).installing).toEqual({ percent: 42 });
    expect(Object.keys((await arun.read("hostAgents.list")).result.agents[0]).filter(name => name.startsWith("install") && name !== "installed")).toEqual([]);
    expect(await priya.change("hostAgents.cancel", { provider: "claude" })).toMatchObject({ result: { cancelled: true } });
    await vi.waitFor(async () => { const now = await row(arun); expect([now.installing, now.lastInstall]).toEqual([undefined, undefined]); });
    await arun.change("hostAgents.install", { provider: "claude" });
    finish("no-space");
    await vi.waitFor(async () => expect((await row(priya)).lastInstall).toEqual({ outcome: "no-space", at: 7 }));
    expect(await arun.change("hostAgents.cancel", { provider: "claude" })).toMatchObject({ result: { cancelled: false } });
    expect(await arun.change("hostAgents.install", { provider: "antigravity" })).toMatchObject({ ok: false, error: { code: "host-operation-failed" } });
    // It ends with the access of whoever started it.
    await arun.change("hostAgents.install", { provider: "claude" });
    host.plane.publish({ members: [host.arun, { ...host.priya, role: "admin" }] });
    await vi.waitFor(() => expect(signals.at(-1)!.aborted).toBe(true), { timeout: 5_000 });
    expect(await arun.change("hostAgents.install", { provider: "claude" })).toMatchObject({ ok: false, reason: "capability-not-granted" });
    expect(install).toHaveBeenCalledTimes(3);
  });

  posixOnly("shows another administrator that one runs, and nothing else of it", async () => {
    const host = await administered();
    host.plane.publish({ members: [{ ...host.arun, role: "admin" }, { ...host.priya, role: "admin" }] });
    await answered(host);
    const { as } = withAgents(host), arun = as(host.people.arun), priya = as(host.people.priya);
    const { signInId } = (await arun.change("hostAgents.signInLink", { provider: "codex" })).result;
    expect((await priya.codex()).signingIn).toEqual({ by: "another-device" });
    expect((await priya.read("hostAgents.signInState", { signInId })).result).toEqual({ state: "ended", outcome: null });
    expect(await priya.change("hostAgents.signInCancel", { signInId })).toMatchObject({ result: { cancelled: false } });
    expect(await priya.change("hostAgents.signInLink", { provider: "codex" })).toMatchObject({ ok: false, error: { code: "sign-in-busy" } });
    expect((await arun.read("hostAgents.signInState", { signInId })).result.state).toBe("waiting");
  });

  posixOnly("ends a sign-in when its administrator stops being one, and keeps nothing typed in it", async () => {
    const host = await administered(), { as, ptys } = withAgents(host), arun = as(host.people.arun);
    const { terminalId } = (await arun.change("hostAgents.signIn", { provider: "codex", ...size })).result;
    expect(await arun.change("hostAgents.write", { terminalId, data: "one-time-code" })).toMatchObject({ ok: true });
    expect(ptys[0]!.typed).toEqual(["one-time-code"]);
    const digests = () => host.profile.hostDb.prepare("SELECT payload_digest FROM remote_receipts ORDER BY rowid DESC LIMIT 1").pluck().all() as string[];
    const before = digests();
    expect(before).toHaveLength(1);
    host.plane.publish({ members: [host.arun, host.priya] });
    await answered(host);
    await vi.waitFor(async () => expect(digests()).not.toEqual(before), { timeout: 5_000 });
    expect(await arun.read("hostAgents.terminal", { terminalId })).toEqual({ ok: false, reason: "capability-not-granted" });
  });

  posixOnly("keeps an agent off for every device once it is turned off, also after a restart", async () => {
    const host = await administered("personal"), { as, home } = withAgents(host), arun = as(host.people.arun);
    expect(await arun.change("hostAgents.allow", { provider: "codex", allowed: false })).toMatchObject({ ok: true, result: { provider: "codex", allowed: false } });
    expect(await arun.codex()).toMatchObject({ allowed: false, unavailable: expect.arrayContaining(["not-allowed"]) });
    expect(await withAgents(host, home).as(host.people.arun).codex()).toMatchObject({ allowed: false });
    const both = await Promise.all([arun.change("hostAgents.allow", { provider: "claude", allowed: false }), arun.change("hostAgents.allow", { provider: "codex", allowed: true })]);
    expect(both).toMatchObject([{ ok: true }, { ok: true }]);
    expect(await readForbiddenAgents(home)).toEqual(["claude"]);
    expect(await arun.codex()).toMatchObject({ allowed: true, unavailable: ["signed-out"] });
    // Rules someone else could have written are no rules: nothing is listed, and nothing starts.
    fs.chmodSync(hostAgentRulesFile(home), 0o666);
    expect(await withAgents(host, home).as(host.people.arun).read("hostAgents.list")).toMatchObject({ ok: false, reason: "failed" });
  });

  it("says how zeros is started here, to an app that asks", async () => {
    const windows = process.platform === "win32", host = await administered(), home = tempDir("zeros-agents-");
    const start = windows ? path.join(home, "AppData", "Local", "Microsoft", "WindowsApps") : path.join(home, ".local", "bin"), launcher = path.join(home, "install", windows ? "zeros.cmd" : "zeros");
    fs.mkdirSync(start, { recursive: true });
    const command = async (zeros: Parameters<typeof withAgents>[3], params: object = { command: true, refresh: true }) => {
      const read = await withAgents(host, home, undefined, zeros).as(host.people.arun).read("hostAgents.list", params);
      return HostAgentsListSchema.parse(read.result).command;
    };
    expect(await command({ launcher, path: start })).toBe(windows ? launcher.replace(/\.cmd$/, "") : "~/install/zeros");
    expect(addStartFile(launcher, { home, path: start })).toBe(true);
    expect(await command({ launcher, path: start })).toBe("zeros");
    // This account's shell finds none by that name.
    expect(await command({ launcher })).toBe(windows ? launcher.replace(/\.cmd$/, "") : "~/install/zeros");
    expect(await command({ launcher, path: start }, {})).toBeUndefined();
    expect(await command({ path: start })).toBeUndefined();
    // Nobody could paste it as one line. The list still comes.
    expect(await command({ launcher: path.join(home, "in\nstall", "zeros") })).toBeUndefined();
  });

  it("is not for a device limited to repositories without agents, whoever holds it", async () => {
    const host = await administered("personal"), { as } = withAgents(host);
    host.services.controllers.regrant(host.people.arun.controllerId, { repositories: { web: ["read", "edit"] } });
    const principal = { ...host.people.arun, grantEpoch: host.services.controllers.grant(host.people.arun.controllerId)!.epoch };
    expect(await as(principal).read("hostAgents.list")).toEqual({ ok: false, reason: "capability-not-granted" });
    expect(await as(principal).change("hostAgents.signInLink", { provider: "codex" })).toMatchObject({ ok: false, reason: "capability-not-granted" });
  });
});

describe.skipIf(process.platform === "win32")("GitHub for git and gh on a person's own computer", () => {
  const place = { kind: "host", hostId: HOST } as const, TOKEN = "ghu_for_git_and_gh";
  async function withGithub(kind: "organization" | "personal" = "personal") {
    // Short, as a socket lies in it.
    const home = fs.realpathSync(fs.mkdtempSync("/tmp/zhg-"));
    vi.stubEnv("HOME", home);
    cleanups.push(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    cleanups.push(() => vi.restoreAllMocks());
    const given: (HostGithubCommands | null)[] = [];
    const host = await enrolledHost({ kind, port: port => { port.useGithub = commands => { given.push(commands); }; } });
    host.plane.githubUse(() => ({ state: "token", token: TOKEN, expiresInMs: 500_000 }));
    host.services.repositories.confirmGithub("web", "me/web");
    await answered(host);
    const { arun } = host.people;
    const word = (project = "me/web", at = Date.now()) => {
      const payload = JSON.stringify({ format: 1, hostId: HOST, profileId: PROFILE, project, at });
      return { payload, deviceKey: host.devices.arun, signature: host.keys.arun.sign(remoteGithubSigned("standing", payload)) };
    };
    const change = (operationName: "hostGithub.allow" | "hostGithub.end", params: unknown, principal = arun) => {
      const sent = operation(principal, operationName, place as never, params);
      return host.services.adapter.operate(principal, sent.request, sent.params);
    };
    const show = (principal = arun) => host.services.adapter.read(principal, { principal, operation: "hostGithub.show", destination: place });
    const folders = () => { try { return fs.readdirSync(path.join(home, ".local-zeros-git")); } catch { return []; } };
    /** The repositories that Git asks Zeros about. */
    const settings = () => [...new Set([...fs.readFileSync(path.join(given.at(-1)!.bin, "..", "github.gitconfig"), "utf8").matchAll(/credential "https:\/\/github\.com\/(.+?)(?:\.git)?"/g)].map(found => found[1]))];
    const listed = () => host.services.adapter.operationCatalog().operations.flatMap(each => each.state === "available" && each.operation.startsWith("hostGithub.") ? [each.operation] : []).sort();
    return { ...host, given, word, change, show, folders, settings, listed };
  }
  const works = { timeout: 5_000, interval: 10 };

  it("takes the permission of a device that may push there, uses it, and says how it went", async () => {
    const host = await withGithub(), { arun } = host.people;
    expect(host.listed()).toEqual(["hostGithub.allow", "hostGithub.end", "hostGithub.projects", "hostGithub.show"]);
    await vi.waitFor(() => expect(host.given).toHaveLength(1), works);
    expect(await host.show()).toEqual({ ok: true, result: { repositories: [{ repositoryId: "web", project: "me/web", until: null, answer: null }] } });
    const at = Date.now(), until = at + REMOTE_GITHUB_STANDING_MS;
    expect(await host.change("hostGithub.allow", { standing: host.word("me/web", at) })).toEqual({ ok: true, result: { until } });
    await vi.waitFor(async () => expect(await host.show()).toEqual({ ok: true, result: { repositories: [{ repositoryId: "web", project: "me/web", until, answer: "works" }] } }), works);
    expect([host.settings(), host.plane.used]).toEqual([["me/web"], ["me/web"]]);
    // One that isn't here, and one that this device didn't sign.
    for (const standing of [host.word("me/api"), { ...host.word(), signature: host.word("me/api").signature }])
      expect(await host.change("hostGithub.allow", { standing })).toMatchObject({ ok: false, reason: "failed", error: { code: "host-operation-failed" } });
    expect(await host.change("hostGithub.end", {})).toEqual({ ok: true, result: { ended: true } });
    expect([host.settings(), await host.show()]).toEqual([[], { ok: true, result: { repositories: [{ repositoryId: "web", project: "me/web", until: null, answer: null }] } }]);
    expect(host.services.adapter.hasTurnFor(arun.controllerId)).toBe(false);
  });

  it("ends with the repository and with the device", async () => {
    const host = await withGithub();
    await host.change("hostGithub.allow", { standing: host.word() });
    await vi.waitFor(() => expect(host.settings()).toEqual(["me/web"]), works);
    host.services.repositories.retire("web");
    expect(host.settings()).toEqual([]);
    const kept = () => host.profile.hostDb.prepare("SELECT project FROM host_github_standing").pluck().all();
    expect(kept()).toEqual(["me/web"]);
    host.services.controllers.revoke(host.people.arun.controllerId);
    expect(kept()).toEqual([]);
  });

  it("ends when Zeros lists the device no more", async () => {
    const host = await withGithub();
    await host.change("hostGithub.allow", { standing: host.word() });
    await vi.waitFor(() => expect(host.settings()).toEqual(["me/web"]), works);
    host.plane.publish({ members: [{ ...host.arun, trusted: false, devices: [host.devices.priya] }] });
    await vi.waitFor(() => expect(host.settings()).toEqual([]), works);
  });

  it("isn't for a device that may not push there", async () => {
    const host = await withGithub(), { arun } = host.people;
    const { epoch } = host.services.controllers.regrant(arun.controllerId, { repositories: { web: ALL.filter(each => each !== "push-publish") } });
    const now = { ...arun, grantEpoch: epoch }, refused = { ok: false, reason: "capability-not-granted" };
    expect(await host.show(now)).toMatchObject(refused);
    expect(await host.change("hostGithub.allow", { standing: host.word() }, now)).toMatchObject(refused);
    expect(await host.change("hostGithub.end", {}, now)).toMatchObject(refused);
    expect(host.plane.used).toEqual([]);
  });

  it("says on every computer what the repositories are called where this device may push, and isn't there otherwise on an organization's", async () => {
    const named = (host: Awaited<ReturnType<typeof withGithub>>, principal = host.people.arun) => host.services.adapter.read(principal, { principal, operation: "hostGithub.projects", destination: place });
    const found = { ok: true, result: { repositories: [{ repositoryId: "web", project: "me/web" }] } };
    expect(await named(await withGithub())).toEqual(found);
    const host = await withGithub("organization");
    expect(await named(host)).toEqual(found);
    host.services.controllers.regrant(host.people.arun.controllerId, { repositories: { web: ["read", "edit", "create-workspace"] } });
    const now = { ...host.people.arun, grantEpoch: host.services.controllers.grant(host.people.arun.controllerId)!.epoch };
    expect(await named(host, now)).not.toMatchObject({ result: { repositories: [{}] } });
    expect([host.listed(), host.given, host.folders()]).toEqual([["hostGithub.projects"], [], []]);
    expect(await host.show()).toMatchObject({ ok: false, reason: "not-available" });
    expect(await host.change("hostGithub.allow", { standing: host.word() })).toMatchObject({ ok: false, reason: "not-available" });
    expect(await host.change("hostGithub.end", {})).toMatchObject({ ok: false, reason: "not-available" });
    expect(host.plane.used).toEqual([]);
  });

  it("goes with the host, and is there again before anything starts", async () => {
    const host = await withGithub();
    await host.change("hostGithub.allow", { standing: host.word() });
    await vi.waitFor(() => expect(host.settings()).toEqual(["me/web"]), works);
    expect(host.folders()).toHaveLength(1);
    await host.running.stop();
    expect([host.folders(), host.given.at(-1)]).toEqual([[], null]);
    await host.serve();
    expect(host.settings()).toEqual(["me/web"]);
  });
});

it("shows update counts only while waiting, to a manager who asked for them", async () => {
  const own = await enrolledHost({ kind: "personal" });
  await answered(own);
  const blockers = { terminals: 2, agents: 1, signIns: 1, installations: 0 };
  const update = { version: "1", available: "2", state: "waiting" };
  Object.assign(own.services.adapter["deps"], { update: { show: () => update } });
  Object.assign(own.port, { updateBlockers: () => blockers });
  const read = (params: object) => own.services.adapter.read(own.people.arun, {
    principal: own.people.arun, operation: "hostUpdate.show", destination: { kind: "host", hostId: HOST }, params });
  expect(await read({})).toEqual({ ok: true, result: update });
  expect(await read({ includeBlockers: true })).toEqual({ ok: true, result: { ...update, blockers } });
  update.state = "idle";
  expect(await read({ includeBlockers: true })).toEqual({ ok: true, result: update });
  const shared = await enrolledHost();
  await answered(shared);
  Object.assign(shared.services.adapter["deps"], { update: { show: () => update } });
  expect(await shared.services.adapter.read(shared.people.priya, { principal: shared.people.priya, operation: "hostUpdate.show",
    destination: { kind: "host", hostId: HOST }, params: { includeBlockers: true } })).toMatchObject({ ok: false, reason: "capability-not-granted" });
});

it.each([false, true])("reports the room only when asked by the directory server (header %s)", async requested => {
  const { EnrolledHost } = await import("../enrollment");
  const { ensureHostIdentity } = await import("../host-db");
  const dir = tempDir("room-"), db = openHostStateDb(path.join(dir, "host.db"), { bootId: randomUUID() });
  const signal = new AbortController().signal;
  const host = new EnrolledHost({ signal, say: vi.fn(), removed: vi.fn() });
  const room = { roomId: randomBytes(16).toString("base64url"), slot: randomBytes(16).toString("base64url") };
  const reports: unknown[] = [];
  let now = 0, kept = false;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/room")) {
      reports.push(JSON.parse(JSON.parse(String(init!.body)).payload).room);
      return kept ? new Response(null, { status: 204 }) : Response.json({ error: { code: "not_personal" } }, { status: 409 });
    }
    const showing = new Headers(init?.headers).get("X-Zeros-Chat-View");
    return Response.json({ state: "unchanged" }, { headers: {
      ...(requested && { "X-Zeros-Report-Room": "1" }),
      ...(showing === "1" && { "X-Zeros-Chat-Pace": "0/1@200" }),
    } });
  });
  try {
    ensureHostIdentity(db);
    const trust = { key: generateDeviceKey().signer.publicKey, sequence: 1 };
    new HostDirectoryStore(db).enroll({ machineId: MACHINE, origin: "https://zeros.example", trust, personalOwner: null }, Date.now());
    host.open(db, { kind: "protected", load: () => null, create: made => made! }, room);
    expect(await host.tell()).toBe("not-kept");
    const check = async () => {
      expect(await host.directory.ask({} as never, signal)).toEqual({ state: "unchanged" });
      await new Promise(resolve => setImmediate(resolve));
    };
    await check();
    now = 599_999;
    await check();
    expect(reports).toEqual(requested ? [room, room] : [room]);
    now++;
    kept = true;
    await check();
    now += 600_000;
    await check();
    expect(reports).toEqual(requested ? [room, room, room] : [room]);
    expect(await host.directory.ask({} as never, signal, true)).toEqual({ answer: { state: "unchanged" }, pace: "0/1@200" });
  } finally {
    clock.mockRestore();
    network.mockRestore();
    db.close();
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

it("reports screen changes on the held question at most once a second, without changing the signed body", async () => {
  vi.useFakeTimers();
  const seen: [number, string | null][] = [];
  let visible = false;
  const chat = { showingChat: () => visible, chatShare: vi.fn(), onChatView: undefined as undefined | (() => void) };
  const send = askDirectoryAt("https://zeros.example", { fetcher: async (_, init) => {
    expect(JSON.parse(init!.body as string)).toEqual({ payload: "unchanged" });
    seen.push([performance.now(), new Headers(init!.headers).get("X-Zeros-Chat-View")]);
    return new Response('{"state":"unchanged"}', { headers: { "X-Zeros-Chat-Pace": visible ? "1/21@200" : "normal" } });
  } });
  const requests = new DirectoryRequests({
    look() {}, save() {}, pause() {}, take: () => ({ ok: true, changed: false, fresh: true }),
    question: () => ({ signed: { payload: "unchanged" } }) as never,
  }, send, { chat });
  try {
    requests.start();
    await vi.advanceTimersByTimeAsync(10);
    visible = true;
    chat.onChatView!();
    await vi.advanceTimersByTimeAsync(10);
    expect(chat.chatShare).toHaveBeenLastCalledWith({ position: 1, count: 21, server: 200 });
    for (let i = 0; i < 99; i++) {
      visible = !visible;
      chat.onChatView!();
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(seen).toEqual([[0, "0"], [10, "1"], [1010, "0"]]);
    expect(chat.chatShare).toHaveBeenLastCalledWith(undefined);
  } finally { await requests.stop(); vi.useRealTimers(); }
});

it("keeps the pace across the five-second gap and a held 25-second directory request", async () => {
  const { ChatSlots } = await import("../chat-slots");
  vi.useFakeTimers();
  let slots: InstanceType<typeof ChatSlots> | undefined;
  const answers: number[] = [];
  const requests = new DirectoryRequests({
    look() {}, save() {}, pause() {}, take: () => ({ ok: true, changed: false, fresh: true }),
    question: () => ({ signed: {} }) as never,
  }, async (_, signal) => {
    // Immediate answer after a view change. Later questions wait on the server plus transit.
    if (answers.length) await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 25_200);
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    return { answer: {}, pace: "0/1@" + performance.now() };
  }, { chat: { showingChat: () => true, chatShare: share => {
    if (!share) return;
    answers.push(performance.now());
    if (slots) slots.set(share);
    else slots = new ChatSlots(share);
  } } });
  try {
    requests.start();
    await vi.advanceTimersByTimeAsync(29_000);
    slots!.sent();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(slots!.next(0)).toBe(30_100);
    await vi.advanceTimersByTimeAsync(25_550);
    expect(answers).toEqual([0, 30_200, 55_650]);
  } finally { await requests.stop(); vi.useRealTimers(); }
});
