import { execFileSync } from "node:child_process";
import { randomUUID, type KeyObject } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { expect, vi } from "vitest";
import type { RemoteDirectory } from "@zeros/protocol/remote-directory";
import type { RemoteCapability, RemotePrincipal } from "@zeros/protocol/remote-host";
import { operation, tempDir } from "../../transport/__tests__/remote-host-fixtures";
import { getWorkspaceById } from "../../git/state";
import { hostDeviceSigner, type HostKeyStore } from "../device-key-store";
import { generateDeviceKey } from "../device-keys";
import { HostDirectoryStore } from "../directory-store";
import { askDirectoryAt } from "../directory-requests";
import { ensureHostIdentity } from "../host-db";
import { composeHostServices, hostServeSteps, serveHost } from "../serve";
import { loopbackDirectory } from "./directory-fixtures";

export const EVERYTHING: RemoteCapability[] = ["read", "edit", "create-workspace", "commit-local", "push-publish", "run-agent", "terminal"];
type Member = RemoteDirectory["members"][number];
const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Owner", "-c", "user.email=owner@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, env, encoding: "utf8" }).trim();

/**
 * An enrolled organization machine with the host's own engine and real Git,
 * its directory asked over loopback, and named people who each paired a device.
 */
export async function peopleOnOneHost<N extends string>(names: readonly N[], after: (clean: () => unknown) => void) {
  const parent = fs.realpathSync(tempDir("zhp-")), repo = path.join(parent, "web"), remote = path.join(parent, "origin.git"), root = path.join(parent, "host");
  after(() => fs.rmSync(parent, { recursive: true, force: true }));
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
  let plane!: Awaited<ReturnType<typeof loopbackDirectory>>;
  const setup = steps.openProfile();
  try {
    const identity = ensureHostIdentity(setup.hostDb);
    plane = await loopbackDirectory({ ...identity, hostKey: hostDeviceSigner(setup.hostDb, store).publicKey }, {
      revision: 1, maxAgeMs: 86_400_000, projects: [{ projectId, name: "Web" }], members: names.map(name => member(name)),
      machine: { machineId, kind: "organization", ownerId: randomUUID(), trustedPeople: true, offlineHistory: "prohibited" },
    });
    after(() => plane.close());
    new HostDirectoryStore(setup.hostDb).enroll({ machineId, origin: plane.origin, trust: plane.trust, personalOwner: null }, Date.now());
  } finally { setup.release(); }

  const running = await serveHost({ ...steps, composeServices: profile => composeHostServices(profile, {
    ...profile.identity, deviceAdmission: { store }, directory: { ask: askDirectoryAt(plane.origin), timing: { look: 50, held: 50 } },
  }) });
  after(() => running.stop());
  const { services } = running, db: Database.Database = running.profile.hostDb;
  services.repositories.approve("web", repo);
  new HostDirectoryStore(db).place("web", projectId, Date.now());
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
  const must = async <T>(reply: ReturnType<typeof read>): Promise<T> => {
    const result = await reply;
    if (!result.ok) throw new Error(`${result.reason} ${JSON.stringify(result.error ?? "")}`);
    return result.result as T;
  };
  const workspace = async (name: N) => (await must<{ workspaceId: string }>(operate(name, "workspace.create", null, {}))).workspaceId;
  const checkout = (workspaceId: string) => {
    const native = db.prepare("SELECT native_workspace_id FROM remote_workspace_bindings WHERE workspace_id = ?").pluck().get(workspaceId) as string;
    return getWorkspaceById(native)!.path;
  };
  const share = async (name: N, workspaceId: string, visibility: "private" | "shared" | "project", to: readonly N[] = []) => {
    const { sharing } = await must<{ sharing: { revision: number } }>(read(name, "workspace.access", workspaceId));
    await must(operate(name, "workspace.share", workspaceId, { visibility, accounts: to.map(other => people[other].accountId), expectedRevision: sharing.revision }));
  };
  return { running, services, db, plane, heard, people, principals, member, repo, parent, projectId, read, operate, must, workspace, checkout, share, hostId };
}
