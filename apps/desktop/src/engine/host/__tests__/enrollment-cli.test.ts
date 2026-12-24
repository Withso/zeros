import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteDirectory } from "@zeros/protocol/remote-directory";
import { REMOTE_MACHINE_PROOF_MS, RemoteMachineEnrollSchema, RemoteMachinePersonSchema, remoteMachineHostProof } from "@zeros/protocol/remote-machines";
import { tempDir } from "../../transport/__tests__/remote-host-fixtures";
import { describeHost, HostAdminChannel } from "../admin-channel";
import { HostWorkspaceBindings } from "../bindings";
import { HostControllers } from "../controllers";
import { generateDeviceKey, nodeRemoteCrypto } from "../device-keys";
import { HostDirectoryStore } from "../directory-store";
import { parseEnrollment, runEnrollment } from "../enrollment-cli";
import { readHostIdentity } from "../host-db";
import { hostUnlockKey, runInternalHost } from "../internal-launch";
import { protectedHostKeys } from "../protected-host";
import { hostServeSteps, serveHost } from "../serve";
import { openHostProfile } from "../start";
import { itDirectHost } from "./profile-fixtures";
import { loopbackDirectory } from "./directory-fixtures";

const LEASE = "zd-1/0123456789ab", PHRASE = "a phrase for tests only", ORG = randomUUID(), WEB = randomUUID();
const ARUN = randomUUID(), PRIYA = randomUUID();
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

type Member = RemoteDirectory["members"][number];
/** Zeros on loopback, for one computer: its routes as the signed-in person, and the directory its host asks for. */
async function zeros() {
  let machine: { machineId: string; organizationId: string | null } | null = null, plane: Awaited<ReturnType<typeof loopbackDirectory>> | null = null;
  let trustedPeople = false, lost = false, refuse: { status: number; code: string } | null = null;
  const calls: string[] = [], names: Record<string, string> = { [ARUN]: "Arun", [PRIYA]: "Priya" };
  const members = () => plane?.facts.members ?? [];
  const account = {
    accountId: ARUN, base: "", serverNow: () => Date.now(),
    async machineRequest(method: string, route: string, body?: unknown): Promise<{ status: number; data: unknown; code?: string }> {
      calls.push(`${method} ${route.replace(/[0-9a-f-]{36}/g, "*")}`);
      if (refuse) return { ...refuse, data: null };
      if (route === "/v1/remote-hosts/machines") {
        const input = RemoteMachineEnrollSchema.parse(body);
        if (Math.abs(input.at - Date.now()) > REMOTE_MACHINE_PROOF_MS ||
            !nodeRemoteCrypto.verify(input.hostKey, Buffer.from(remoteMachineHostProof({ ...input, accountId: ARUN })), input.signature)) return { status: 403, data: null, code: "machine_proof_invalid" };
        const kind = input.organizationId ? "organization" as const : "personal" as const;
        machine ??= { machineId: randomUUID(), organizationId: input.organizationId };
        if (!plane) {
          plane = await loopbackDirectory({ hostId: input.hostId, profileId: input.profileId, hostKey: input.hostKey }, {
            revision: 1, maxAgeMs: kind === "personal" ? null : 86_400_000, projects: [],
            machine: { machineId: machine.machineId, kind, ownerId: input.organizationId ?? ARUN, trustedPeople: false, offlineHistory: kind === "personal" ? "allowed" : "prohibited" },
            members: kind === "personal" ? [{ accountId: ARUN, name: "Arun", role: "owner", trusted: false, fullTerminal: false, git: null, devices: [], projects: [] }] : [],
          }, 200);
          cleanups.push(() => plane!.close());
          account.base = plane.origin;
        }
        if (lost) { lost = false; throw new TypeError("fetch failed"); }
        return { status: 201, data: { machineId: machine.machineId, trust: plane.trust } };
      }
      if (!machine || !route.startsWith(`/v1/remote-hosts/machines/${machine.machineId}`)) return { status: 404, data: null, code: "not_found" };
      const person = /\/people\/(.+)$/.exec(route)?.[1];
      if (method === "GET") return { status: 200, data: {
        machine: { machineId: machine.machineId, kind: machine.organizationId ? "organization" : "personal", organizationId: machine.organizationId, name: "Build box",
          hostId: randomUUID(), profileId: randomUUID(), hostKey: "A".repeat(43), lastAnsweredAt: null, administer: true, devices: null },
        settings: { trustedPeople, offlineHistory: "prohibited", maxAgeMs: 86_400_000 },
        people: members().map(row => ({ accountId: row.accountId, name: row.name, trusted: row.trusted, fullTerminal: row.fullTerminal, devices: row.devices.length,
          projects: row.projects.map(({ revision: _revision, ...project }) => project) })),
        organization: { members: Object.entries(names).map(([accountId, name]) => ({ accountId, name })), projects: [{ projectId: WEB, name: "Web" }] },
      } };
      if (method === "DELETE" && !person) { machine = null; return { status: 204, data: null }; }
      if (method === "PATCH") { trustedPeople = (body as { trustedPeople: boolean }).trustedPeople; plane!.publish({ machine: { ...plane!.facts.machine, trustedPeople } }); return { status: 204, data: null }; }
      const rest = members().filter(row => row.accountId !== person);
      if (method === "DELETE") { plane!.publish({ members: rest }); return { status: 204, data: null }; }
      const input = RemoteMachinePersonSchema.parse(body);
      if (input.trusted && !trustedPeople) return { status: 409, data: null, code: "machine_trust_off" };
      const member: Member = { accountId: person!, name: names[person!]!, role: "member", trusted: input.trusted, fullTerminal: input.fullTerminal, git: null,
        devices: members().find(row => row.accountId === person)?.devices ?? [], projects: input.projects.map(row => ({ ...row, revision: Date.now() })) };
      plane!.publish({ projects: [{ projectId: WEB, name: "Web" }], members: [...rest, member] });
      return { status: 204, data: null };
    },
  };
  return { account, calls, loseNextAnswer: () => { lost = true; }, refuse: (value: typeof refuse) => { refuse = value; }, plane: () => plane!,
    signedIn: async (lease: string, work: (value: typeof account) => Promise<void>) => { expect(lease).toBe(LEASE); await work(account); return 0; } };
}

async function profile() {
  const parent = fs.realpathSync(tempDir("zhe-")), root = path.join(parent, "host");
  cleanups.push(() => fs.rmSync(parent, { recursive: true, force: true }));
  const quiet = { out: () => undefined, err: () => undefined };
  expect(await runInternalHost(["init", "--profile", root], { secret: async () => PHRASE, io: quiet })).toBe(0);
  const service = await zeros(), said: string[] = [], lacks: string[] = [];
  const run = async (...args: string[]) => {
    said.length = 0;
    const code = await runEnrollment([...args, "--profile", root], { secret: async () => PHRASE, out: line => said.push(line), err: line => said.push(`! ${line}`), signedIn: service.signedIn as never, spacesProblems: async () => lacks });
    return { code, said: [...said] };
  };
  const records = <T>(read: (db: ReturnType<typeof openHostProfile>["hostDb"]) => T): T => {
    const opened = openHostProfile({ root });
    try { return read(opened.hostDb); } finally { opened.release(); }
  };
  const repository = (id: string) => {
    const at = path.join(parent, id);
    execFileSync("git", ["init", "-q", at], { env: { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    return at;
  };
  const serve = async () => {
    const running = await serveHost(hostServeSteps({ root, deviceAdmission: (_state, db) => ({
      store: protectedHostKeys(db, hostUnlockKey(PHRASE, readHostIdentity(db)!.profileId), "resume").store,
    }) }));
    const { profile, services } = running;
    const channel = new HostAdminChannel({ profileRoot: profile.layout.root, runtimeDir: profile.layout.runtimeDir, admin: services.admin,
      status: () => describeHost({ admin: services.admin, profile, startedAt: 0, services: {}, controllerSocket: null, adminSocket: channel.socketPath }) });
    await channel.start();
    const stop = async () => { await channel.stop(); await running.stop(); };
    cleanups.push(stop);
    return { ...running, stop };
  };
  return { root, parent, service, run, records, lacks, repository, serve };
}

it("takes exactly the commands it documents", () => {
  const at = ["--profile", "/p"], signed = ["--preview", LEASE, ...at];
  expect(parseEnrollment(["enroll", "--personal", "--name", "Studio", ...signed])).toEqual({ kind: "enroll", root: "/p", lease: LEASE, organizationId: null, name: "Studio" });
  expect(parseEnrollment(["people", "set", PRIYA, "--project", `${WEB}=read,edit`, "--limit", "3", "--own-workspaces", "--trusted", "--full-terminal", ...signed])).toEqual({
    kind: "people-set", root: "/p", lease: LEASE, accountId: PRIYA,
    person: { trusted: true, fullTerminal: true, projects: [{ projectId: WEB, capabilities: ["read", "edit"], otherWorkspaces: false, workspaceLimit: 3 }] },
  });
  expect(parseEnrollment(["people", "set", PRIYA, "--project", `${WEB}=read,edit`, "--project", `${ORG}=read`, "--isolated", ...signed])).toMatchObject({
    person: { trusted: false, fullTerminal: false, projects: [{ projectId: WEB, capabilities: ["read", "edit", "terminal"] }, { projectId: ORG, capabilities: ["read"] }] },
  });
  expect(parseEnrollment(["repositories", "place", "web", "--none", ...at])).toEqual({ kind: "place", root: "/p", repositoryId: "web", projectId: null });
  for (const args of [
    ["enroll", ...signed], ["enroll", "--personal", "--organization", ORG, ...signed], ["enroll", "--organization", "acme", ...signed], ["enroll", "--personal", ...at],
    ["enroll", "--personal", "--trusted", ...signed], ["enroll", "--personal", "--personal", ...signed], ["enroll", "--personal", "--preview", LEASE, "--profile", "relative"],
    ["release", ...at], ["release", "--this-computer-only", ...signed], ["release", "now", ...signed],
    ["people", "set", PRIYA, "--full-terminal", ...signed], ["people", "set", PRIYA, "--project", `${WEB}=run-agent`, ...signed], ["people", "set", PRIYA, "--project", `${WEB}=everything`, ...signed],
    ["people", "set", PRIYA, "--project", `${WEB}=read`, "--project", `${WEB}=edit`, ...signed], ["people", "set", PRIYA, "--limit", "-1", ...signed], ["people", "set", "priya", ...signed],
    ["people", "set", PRIYA, "--project", `${WEB}=read,edit`, "--isolated", "--trusted", ...signed], ["people", "set", PRIYA, "--project", `${WEB}=read`, "--isolated", ...signed],
    ["people", "set", PRIYA, "--project", `${WEB}=read,edit,run-agent`, "--isolated", ...signed], ["people", "set", PRIYA, "--isolated", ...signed],
    ["people", "remove", PRIYA, "--trusted", ...signed], ["people", "trust", "maybe", ...signed], ["people", ...signed], ["projects", "create", " ", ...signed],
    ["workspaces", "assign", WEB, ...at], ["workspaces", "assign", "web", "--to", PRIYA, ...at], ["workspaces", "assign", WEB, "--to", "priya", ...at], ["workspaces", "owners", WEB, ...at],
    ["repositories", "place", "web", ...at], ["repositories", "place", "web", "--none", "--project", WEB, ...at], ["repositories", "place", "web", "--project", "web", ...at],
  ]) expect(parseEnrollment(args), args.join(" ")).toBeNull();
});

describe("enrolling", () => {
  itDirectHost("an own computer keeps its owner every workspace, also when the answer was lost", async () => {
    const host = await profile(), earlier = randomUUID();
    host.records(db => new HostWorkspaceBindings(db).create({ ...readHostIdentity(db)!, workspaceId: earlier, repositoryId: "web", nativeWorkspaceId: "ws_abc123-old" }));
    host.service.loseNextAnswer();
    expect((await host.run("enroll", "--personal", "--preview", LEASE)).code).not.toBe(0);
    expect(host.records(db => new HostDirectoryStore(db).read())).toBeNull();
    const enrolled = await host.run("enroll", "--personal", "--preview", LEASE);
    expect(enrolled.code).toBe(0);
    expect(enrolled.said.join("\n")).not.toContain(PHRASE);
    expect(host.records(db => db.prepare("SELECT workspace_id, owner_account, visibility FROM remote_workspace_access").all())).toEqual([{ workspace_id: earlier, owner_account: ARUN, visibility: "private" }]);
    expect(await host.run("enroll", "--personal", "--preview", LEASE)).toMatchObject({ code: 1, said: [expect.stringContaining("already enrolled")] });
    expect(host.service.calls).toHaveLength(2);

    const running = await host.serve();
    await vi.waitFor(async () => expect((await host.run("enrollment", "--json")).said[0]).toContain('"kind":"personal"'), { timeout: 5_000 });
    expect(await host.run("repositories", "place", "web", "--none")).toMatchObject({ code: 1 });
    await running.stop();
  }, 20_000);

  itDirectHost("asks nothing of Zeros with the wrong phrase, and keeps nothing it refuses", async () => {
    const host = await profile();
    const wrong = await runEnrollment(["enroll", "--personal", "--preview", LEASE, "--profile", host.root], { secret: async () => "not the phrase at all", err: () => undefined, out: () => undefined, signedIn: host.service.signedIn as never });
    expect(wrong).not.toBe(0);
    expect(host.service.calls).toEqual([]);
    host.service.refuse({ status: 403, code: "forbidden" });
    expect(await host.run("enroll", "--organization", ORG, "--preview", LEASE)).toEqual({ code: 1, said: ["! Only an administrator of this organization can do that."] });
    expect(host.records(db => new HostDirectoryStore(db).read())).toBeNull();
    expect(await host.run("people", "list", "--preview", LEASE)).toMatchObject({ code: 1, said: [expect.stringContaining("not enrolled")] });
  });

  itDirectHost("an organization's computer: people are let in while it runs, and the owner hears what someone not trusted could change", async () => {
    const host = await profile(), folder = host.repository("web");
    expect((await host.run("enroll", "--organization", ORG, "--preview", LEASE)).code).toBe(0);
    const running = await host.serve(), { services } = running;
    services.repositories.approve("web", folder);
    await vi.waitFor(async () => expect((await host.run("enrollment")).said[0]).toContain("organization"), { timeout: 5_000 });
    expect((await host.run("enrollment")).said[1]).toContain("in no project");
    expect(await host.run("repositories", "place", "api", "--project", WEB)).toMatchObject({ code: 1, said: [expect.stringContaining("No approved repository api")] });
    expect((await host.run("repositories", "place", "web", "--project", WEB)).code).toBe(0);
    const phone = generateDeviceKey().signer.publicKey;
    const { controllerId } = services.controllers.register({ deviceKey: phone, displayName: "Priya's phone", repositories: { web: ["read", "edit"] } });

    expect((await host.run("people", "set", PRIYA, "--project", `${WEB}=read,edit`, "--preview", LEASE)).said).toEqual(["Priya may now use 1 project here.", "A device removed here before must be paired again."]);
    host.service.plane().publish({ members: host.service.plane().facts.members.map(member => ({ ...member, devices: [phone] })) });
    const principal = { ...running.profile.identity, controllerId, grantEpoch: 1 };
    const list = () => services.adapter.read(principal, { principal, operation: "workspace.list" });
    await vi.waitFor(async () => expect(await list()).toMatchObject({ ok: true }), { timeout: 5_000 });

    const theirs = randomUUID();
    running.profile.hostDb.transaction(() => {
      new HostWorkspaceBindings(running.profile.hostDb);
      running.profile.hostDb.prepare(`INSERT INTO remote_workspace_bindings (workspace_id, host_id, profile_id, repository_id, native_workspace_id, generation, created_at, updated_at)
        VALUES (?, ?, ?, 'web', 'ws_abc123-hers', 1, 0, 0)`).run(theirs, running.profile.identity.hostId, running.profile.identity.profileId);
      running.profile.hostDb.prepare("INSERT INTO remote_workspace_access (workspace_id, creator_account, creator_controller, owner_account) VALUES (?, ?, ?, ?)").run(theirs, PRIYA, controllerId, PRIYA);
    })();
    const shown = await host.run("people", "list", "--preview", LEASE);
    expect(shown.said.join("\n")).toMatch(new RegExp(`${PRIYA}  Priya  1 device\\n    Web: read, edit\\nOthers in the organization:\\n    ${ARUN}  Arun\\nProjects:\\n    ${WEB}  Web`));
    expect(await host.run("people", "set", PRIYA, "--trusted", "--preview", LEASE)).toMatchObject({ code: 1, said: [expect.stringContaining("does not allow trusted people yet")] });
    expect((await host.run("people", "trust", "on", "--preview", LEASE)).code).toBe(0);
    const trusted = await host.run("people", "set", PRIYA, "--project", `${WEB}=read,edit`, "--trusted", "--preview", LEASE);
    expect(trusted.said).toEqual([expect.stringContaining("trusted"), expect.stringContaining("Until now Priya could change files in 1 workspace here"), `  ${theirs}  web`]);
    // Trusted from now on: what she changed since needs no warning.
    await vi.waitFor(() => expect(services.adapter && running.profile.hostDb.prepare("SELECT document FROM host_directory").pluck().get()).toContain('"trusted":true'));
    const removed = await host.run("people", "remove", PRIYA, "--preview", LEASE);
    expect(removed.said).toEqual(["Priya can no longer use this computer. What they were running ends."]);
    await vi.waitFor(async () => expect(await list()).toEqual({ ok: false, reason: "not-a-member" }), { timeout: 5_000 });
    expect((await host.run("people", "set", PRIYA, "--project", `${WEB}=read`, "--preview", LEASE)).said.at(-1)).toBe("A device removed here before must be paired again.");
    await vi.waitFor(() => expect(running.profile.hostDb.prepare("SELECT document FROM host_directory").pluck().get()).toContain(PRIYA));
    expect(await list()).toEqual({ ok: false, reason: "not-a-member" });

    expect(await host.run("release", "--preview", LEASE)).toEqual({ code: 1, said: ["! This host is running. Stop it first: zeros host stop."] });
    await running.stop();
  }, 30_000);
});

describe("a workspace whose owner is gone", () => {
  itDirectHost("is listed without its content and given an owner at the machine, running or not", async () => {
    const host = await profile(), folder = host.repository("web");
    await host.run("enroll", "--organization", ORG, "--preview", LEASE);
    const orphan = randomUUID(), before = randomUUID(), retired = randomUUID();
    const running = await host.serve(), { hostDb } = running.profile;
    running.services.repositories.approve("web", folder);
    await vi.waitFor(async () => expect((await host.run("enrollment")).said[0]).toContain("organization"), { timeout: 5_000 });
    await host.run("repositories", "place", "web", "--project", WEB);
    for (const [index, id] of [orphan, before, retired].entries()) hostDb.prepare(`INSERT INTO remote_workspace_bindings (workspace_id, host_id, profile_id, repository_id, native_workspace_id, generation, created_at, updated_at)
      VALUES (?, ?, ?, 'web', ?, 1, 0, 0)`).run(id, running.profile.identity.hostId, running.profile.identity.profileId, `ws_abc12${index}-secret-branch`);
    hostDb.prepare("INSERT INTO remote_workspace_access (workspace_id, creator_account, owner_account, visibility) VALUES (?, ?, ?, 'project')").run(orphan, ARUN, ARUN);
    hostDb.prepare("INSERT INTO host_people VALUES (?, 'Arun') ON CONFLICT DO NOTHING").run(ARUN);
    hostDb.prepare("INSERT INTO remote_workspace_retirements (workspace_id, retired_at) VALUES (?, 0)").run(retired);

    const listed = await host.run("workspaces", "owners");
    expect(listed.said.sort()).toEqual([`${orphan}  web  Arun (${ARUN}), no longer here`, `${before}  web  nobody: made before this host was enrolled`].sort());
    expect(listed.said.join()).not.toContain("secret-branch");
    expect(await host.run("workspaces", "assign", orphan, "--to", PRIYA)).toMatchObject({ code: 1, said: [expect.stringContaining("can't see workspaces of this project")] });
    await host.run("people", "set", PRIYA, "--project", `${WEB}=read,edit`, "--preview", LEASE);
    await vi.waitFor(() => expect(hostDb.prepare("SELECT document FROM host_directory").pluck().get()).toContain(PRIYA), { timeout: 5_000 });
    const phone = generateDeviceKey().signer.publicKey, { controllerId } = running.services.controllers.register({ deviceKey: phone, displayName: "Phone", repositories: { web: ["read"] } });
    host.service.plane().publish({ members: host.service.plane().facts.members.map(member => ({ ...member, devices: [phone] })) });
    const principal = { ...running.profile.identity, controllerId, grantEpoch: 1 }, told: string[] = [];
    running.services.controllers.onChange(id => told.push(id));
    const allowed = (id: string) => running.services.adapter.workspaceRevision(principal, id) !== null;
    await vi.waitFor(() => expect(allowed(orphan)).toBe(true), { timeout: 5_000 });
    expect(allowed(before)).toBe(false);
    told.length = 0;
    expect((await host.run("workspaces", "assign", before, "--to", PRIYA)).said).toEqual([`Workspace ${before} is Priya's now.`, expect.stringContaining("Look at what is in it")]);
    expect(allowed(before)).toBe(true);
    expect(told).toEqual([controllerId]);
    host.lacks.push("Python 3 is missing.", "Bubblewrap isn't installed.");
    const isolate = () => host.run("people", "set", PRIYA, "--project", `${WEB}=read,edit`, "--isolated", "--preview", LEASE), asked = host.service.calls.length;
    expect(await isolate()).toEqual({ code: 1, said: ["! This computer can't keep a space for them yet. Nothing was changed.\nPython 3 is missing.\nBubblewrap isn't installed."] });
    expect(host.service.calls).toHaveLength(asked);
    host.lacks.length = 0;
    expect((await isolate()).code).toBe(0);
    await vi.waitFor(() => expect(hostDb.prepare("SELECT document FROM host_directory").pluck().get()).toContain('"terminal"'), { timeout: 5_000 });
    expect((await host.run("workspaces", "assign", before, "--to", PRIYA)).said).toEqual([`Workspace ${before} is Priya's now.`, expect.stringContaining("Priya is isolated here. Their terminal shows them every file in it")]);
    for (const id of [retired, randomUUID()]) expect(await host.run("workspaces", "assign", id, "--to", PRIYA)).toMatchObject({ code: 1, said: [expect.stringContaining("No such workspace")] });

    await running.stop();
    expect((await host.run("workspaces", "assign", orphan, "--to", PRIYA)).code).toBe(0);
    expect(host.records(db => db.prepare("SELECT workspace_id, creator_account, owner_account, owner_revision, visibility FROM remote_workspace_access ORDER BY owner_revision").all())).toEqual([
      { workspace_id: before, creator_account: PRIYA, owner_account: PRIYA, owner_revision: 1, visibility: "private" },
      { workspace_id: orphan, creator_account: ARUN, owner_account: PRIYA, owner_revision: 2, visibility: "project" },
    ]);
    expect((await host.run("workspaces", "owners")).said.every(line => line.endsWith(`Priya (${PRIYA})`))).toBe(true);
  }, 30_000);

  itDirectHost("has no other owner to give on a personal computer", async () => {
    const host = await profile(), id = randomUUID();
    host.records(db => new HostWorkspaceBindings(db).create({ ...readHostIdentity(db)!, workspaceId: id, repositoryId: "web", nativeWorkspaceId: "ws_abc123-old" }));
    expect(await host.run("workspaces", "assign", id, "--to", PRIYA)).toMatchObject({ code: 1, said: [expect.stringContaining("not enrolled")] });
    await host.run("enroll", "--personal", "--preview", LEASE);
    expect(await host.run("workspaces", "assign", id, "--to", PRIYA)).toMatchObject({ code: 1 });
    expect(host.records(db => db.prepare("SELECT owner_account FROM remote_workspace_access").pluck().all())).toEqual([ARUN]);
  });
});

describe("releasing", () => {
  itDirectHost("ends every device's access here, and lets the next owner start again with every workspace theirs", async () => {
    const host = await profile(), workspaceId = randomUUID();
    await host.run("enroll", "--personal", "--preview", LEASE);
    const { controllerId } = host.records(db => {
      new HostWorkspaceBindings(db).create({ ...readHostIdentity(db)!, workspaceId, repositoryId: "web", nativeWorkspaceId: "ws_abc123-old" });
      db.prepare("INSERT INTO remote_workspace_access (workspace_id, creator_account, owner_account, visibility) VALUES (?, ?, ?, 'project')").run(workspaceId, PRIYA, PRIYA);
      db.prepare("INSERT INTO remote_workspace_shares VALUES (?, ?, 1)").run(workspaceId, ARUN);
      db.prepare("INSERT INTO host_directory_devices VALUES (?, 0)").run("A".repeat(43));
      return new HostControllers(db, readHostIdentity(db)!).register({ deviceKey: generateDeviceKey().signer.publicKey, displayName: "A Mac", repositories: { web: ["read"] } });
    });
    const released = await host.run("release", "--preview", LEASE);
    expect(released).toMatchObject({ code: 0, said: [expect.stringContaining("1 paired device lost access")] });
    expect(host.records(db => [new HostDirectoryStore(db).read(), new HostControllers(db, readHostIdentity(db)!).record(controllerId)?.revokedAt !== undefined])).toEqual([null, true]);
    expect(host.records(db => ["remote_workspace_access", "remote_workspace_shares", "host_repository_projects", "host_directory_devices"]
      .map(table => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()))).toEqual([0, 0, 0, 0]);
    expect((await host.run("enroll", "--personal", "--preview", LEASE)).code).toBe(0);
    expect(host.records(db => db.prepare("SELECT creator_account, owner_account, visibility FROM remote_workspace_access").all()))
      .toEqual([{ creator_account: ARUN, owner_account: ARUN, visibility: "private" }]);
  });

  itDirectHost("changes nothing here when Zeros refuses, and still works when Zeros is gone", async () => {
    const host = await profile();
    await host.run("enroll", "--organization", ORG, "--preview", LEASE);
    host.service.refuse({ status: 404, code: "not_found" });
    expect(await host.run("release", "--preview", LEASE)).toMatchObject({ code: 1, said: [expect.stringContaining("--this-computer-only")] });
    expect(host.records(db => new HostDirectoryStore(db).read())).not.toBeNull();
    const calls = host.service.calls.length;
    expect(await host.run("release", "--this-computer-only")).toMatchObject({ code: 0, said: [expect.stringContaining("Released this host"), expect.stringContaining("Zeros still lists it")] });
    expect(host.service.calls).toHaveLength(calls);
    expect(host.records(db => new HostDirectoryStore(db).read())).toBeNull();
  });
});
