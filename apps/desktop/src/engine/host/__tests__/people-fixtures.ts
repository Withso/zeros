import { execFileSync } from "node:child_process";
import { randomUUID, type KeyObject } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { expect, vi } from "vitest";
import type { RemoteDirectory } from "@zeros/protocol/remote-directory";
import { REMOTE_PROTOCOL, type RemoteCapability, type RemotePrincipal } from "@zeros/protocol/remote-host";
import { signRemoteAdmission, type RemoteIntroduction } from "@zeros/protocol/remote-pairing";
import { Client, operation, tempDir } from "../../transport/__tests__/remote-host-fixtures";
import { getWorkspaceById } from "../../git/state";
import { hostDeviceSigner, type HostKeyStore } from "../device-key-store";
import { generateDeviceKey, newRemoteNonce, nodeRemoteCrypto } from "../device-keys";
import { HostDirectoryStore } from "../directory-store";
import { askDirectoryAt } from "../directory-requests";
import { ensureHostIdentity } from "../host-db";
import { composeHostServices, hostServeSteps, serveHost, type HostDeviceAdmissionOptions, type HostHandoverOptions } from "../serve";
import { loopbackDirectory } from "./directory-fixtures";
import { onWindows, profileRoot } from "./profile-fixtures";

export const EVERYTHING: RemoteCapability[] = ["read", "edit", "create-workspace", "commit-local", "push-publish", "run-agent", "terminal"];
type Member = RemoteDirectory["members"][number];
const env = { PATH: onWindows ? process.env.PATH : "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
/** Commits at the test's own time: where that stands still, a commit has the same name in every run. */
export const git = (cwd: string, ...args: string[]) => {
  const date = `@${Math.floor(Date.now() / 1000)} +0000`;
  return execFileSync("git", ["-c", "user.name=Owner", "-c", "user.email=owner@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, encoding: "utf8" }).trim();
};

/** A device's own connection to the host, admitted by its key, speaking what it announces. */
export async function connectDevice(socketPath: string, key: ReturnType<typeof generateDeviceKey>["signer"], principal: RemotePrincipal, hostKey: string, announce: string[]) {
  const client = await Client.connect(socketPath);
  const intro: RemoteIntroduction = { type: "introduce", protocol: REMOTE_PROTOCOL, mode: "admit", versions: [2], nonce: newRemoteNonce() };
  client.send(intro);
  const challenge = await client.waitFor(frame => frame.type === "challenge") as never;
  const signed = signRemoteAdmission(nodeRemoteCrypto, key, intro, challenge, { hostId: principal.hostId, profileId: principal.profileId, hostKey }, principal.controllerId);
  if (!signed.ok) throw new Error("the host's challenge was refused");
  client.send(signed.hello);
  await client.waitFor(frame => frame.type === "welcome");
  await client.call("read", { request: { principal, operation: "session.capabilities", params: { announce } } });
  return client;
}

/**
 * An enrolled machine with the host's own engine and real Git,
 * its directory asked over loopback, and named people who each paired a device.
 */
export async function peopleOnOneHost<N extends string>(names: readonly N[], after: (clean: () => unknown) => void, personal = false,
  options: Pick<Parameters<typeof composeHostServices>[1], "createPort"> & {
    handovers?: (audience: RemoteDirectory["audience"]) => HostHandoverOptions;
    /** Where Zeros serves such work from the origin the computer was enrolled with. None: it answers 404 there. */
    handoversAt?: string;
    relay?: HostDeviceAdmissionOptions["relay"];
  } = {}) {
  const parent = fs.realpathSync.native(tempDir("zhp-")), repo = path.join(parent, "web"), remote = path.join(parent, "origin.git"), root = profileRoot(path.join(parent, "host"));
  after(() => fs.rmSync(parent, { recursive: true, force: true, ...(onWindows && { maxRetries: 40, retryDelay: 100 }) }));
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "shared\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(parent, "clone", "-q", "--bare", repo, remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main", "main:released");
  git(repo, "fetch", "-q");

  let key: KeyObject | null = null;
  const store: HostKeyStore = { kind: "protected", load: () => key, create: made => (key = made!) };
  const steps = hostServeSteps({ root, deviceAdmission: () => ({ store }) });
  const people = Object.fromEntries(names.map(name => [name, { accountId: randomUUID(), key: generateDeviceKey().signer }])) as Record<N, { accountId: string; key: ReturnType<typeof generateDeviceKey>["signer"] }>;
  const projectId = randomUUID(), machineId = randomUUID();
  const member = (name: N, change: Partial<Member> = {}): Member => ({
    accountId: people[name].accountId, name, role: "member", trusted: true, fullTerminal: false, devices: [people[name].key.publicKey],
    git: { githubUserId: "1", name, email: `${name}@users.noreply.github.com` },
    projects: [{ projectId, revision: 1, capabilities: EVERYTHING, otherWorkspaces: true, workspaceLimit: null }], ...change,
  });
  let plane!: Awaited<ReturnType<typeof loopbackDirectory>>, hostKey = "";
  const personalOwner = personal ? people[names[0]!].accountId : null;
  const setup = steps.openProfile();
  let handovers: HostHandoverOptions | undefined;
  try {
    const identity = ensureHostIdentity(setup.hostDb);
    hostKey = hostDeviceSigner(setup.hostDb, store).publicKey;
    handovers = options.handovers?.({ ...identity, hostKey });
    plane = await loopbackDirectory({ ...identity, hostKey }, personalOwner ? {
      revision: 1, maxAgeMs: null, projects: [], members: [member(names[0]!, { trusted: false, projects: [] })],
      machine: { machineId, kind: "personal", ownerId: personalOwner, trustedPeople: false, offlineHistory: "prohibited" },
    } : {
      revision: 1, maxAgeMs: 86_400_000, projects: [{ projectId, name: "Web" }], members: names.map(name => member(name)),
      machine: { machineId, kind: "organization", ownerId: randomUUID(), trustedPeople: true, offlineHistory: "prohibited" },
    });
    after(() => plane.close());
    if (options.handoversAt) plane.handovers(options.handoversAt);
    new HostDirectoryStore(setup.hostDb).enroll({ machineId, origin: plane.origin, trust: plane.trust, personalOwner }, Date.now());
  } finally { setup.release(); }

  // The steps that a program which runs by itself serves with.
  const boot = (runtime = { serveHost, hostServeSteps }) => runtime.serveHost(runtime.hostServeSteps({
    root, deviceAdmission: () => ({ store, relay: options.relay }), createPort: options.createPort, directory: { ask: askDirectoryAt(plane.origin), timing: { look: 50, held: 50 } },
    ...(handovers ? { handovers } : {}),
  }));
  const running = await boot();
  after(() => running.stop());
  const { services } = running, db: Database.Database = running.profile.hostDb;
  services.repositories.approve("web", repo);
  if (!personal) new HostDirectoryStore(db).place("web", projectId, Date.now());
  const heard = () => vi.waitFor(() => expect(db.prepare("SELECT revision FROM host_directory").pluck().get()).toBe(plane.facts.revision), { timeout: 5_000, interval: 10 });
  await heard();
  const principals = Object.fromEntries(names.map(name => {
    const grant = services.controllers.register({ deviceKey: people[name].key.publicKey, displayName: name, repositories: { web: EVERYTHING } });
    return [name, { ...running.profile.identity, controllerId: grant.controllerId, grantEpoch: grant.epoch }];
  })) as Record<N, RemotePrincipal>;
  const { hostId } = running.profile.identity;
  const at = (workspaceId: string) => ({ kind: "workspace" as const, hostId, workspaceId });
  const read = (name: N, op: string, workspaceId?: string, params?: unknown) =>
    services.adapter.read(principals[name], { principal: principals[name], operation: op, ...(workspaceId ? { destination: at(workspaceId) } : {}), ...(params === undefined ? {} : { params }) });
  const operate = (name: N, op: string, workspaceId: string | null, params: unknown) => {
    const sent = operation(principals[name], op, workspaceId ? at(workspaceId) : { kind: "repository", hostId, repositoryId: "web" }, params);
    return services.adapter.operate(principals[name], sent.request, sent.params);
  };
  const connect = async (name: N) => {
    const client = await connectDevice(services.transport.socketPath!, people[name].key, principals[name], hostKey, ["authority"]);
    after(() => client.close());
    return client;
  };
  const must = async <T>(reply: ReturnType<typeof read>): Promise<T> => {
    const result = await reply;
    if (!result.ok) throw new Error(`${result.reason} ${JSON.stringify(result.error ?? "")}`);
    return result.result as T;
  };
  const workspace = async (name: N) => (await must<{ workspaceId: string }>(operate(name, "workspace.create", null, {}))).workspaceId;
  const native = (workspaceId: string) => db.prepare("SELECT native_workspace_id FROM remote_workspace_bindings WHERE workspace_id = ?").pluck().get(workspaceId) as string;
  const checkout = (workspaceId: string) => getWorkspaceById(native(workspaceId))!.path;
  const share = async (name: N, workspaceId: string, visibility: "private" | "shared" | "project", to: readonly N[] = []) => {
    const { sharing } = await must<{ sharing: { revision: number } }>(read(name, "workspace.access", workspaceId));
    await must(operate(name, "workspace.share", workspaceId, { visibility, accounts: to.map(other => people[other].accountId), expectedRevision: sharing.revision }));
  };
  return { boot, running, services, db, plane, heard, people, principals, member, repo, parent, projectId, read, operate, must, workspace, native, checkout, share, connect, hostId };
}
