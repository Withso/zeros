import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, onTestFinished } from "vitest";
import type { RemoteAccessFrame } from "@zeros/protocol/remote-authority";
import { HostAdminChannel } from "../admin-channel";
import { generateDeviceKey } from "../device-keys";
import { readHostDeviceKey } from "../device-key-store";
import { connectDevice, git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

itDirectHost.each([false, true])("refreshes a person's other devices on creation and retirement (personal %s)", async personal => {
  const cleanup: Array<() => unknown> = [];
  onTestFinished(async () => { for (const stop of cleanup.reverse()) await stop(); });
  const w = await peopleOnOneHost(["owner", "other"], stop => cleanup.push(stop), personal);
  const { services, principals } = w;
  const hostKey = readHostDeviceKey(w.db)!;
  const { root, runtimeDir } = w.running.profile.layout;
  const channel = new HostAdminChannel({ profileRoot: root, runtimeDir, admin: services.admin, status: () => { throw Error(); } });
  await channel.start();
  cleanup.push(() => channel.stop());
  const home = join(w.parent, "owner-home");
  mkdirSync(home, { mode: 0o700 });
  const admin = (verb: string, id: string) => promisify(execFile)(process.execPath, [
    "--import", "tsx", join(__dirname, "../../../internal-host-entry.ts"), "host", "workspaces", verb, id,
    "--generation", "1", "--profile", root,
  ], { env: { HOME: home, PATH: process.env.PATH, TSX_DISABLE_CACHE: "1" }, timeout: 20_000 });
  const register = (limited = false) => {
    const key = generateDeviceKey().signer;
    const { controllerId } = services.controllers.register({ deviceKey: key.publicKey, displayName: "Second",
      repositories: { web: ["read"] }, ...(limited && { ownWorkspaces: true }) });
    return { key, principal: { ...principals.owner, controllerId } };
  };
  const same = register(), limited = register(true);
  const devices = [w.people.owner.key, same.key, limited.key].map(key => key.publicKey);
  const owner = { ...w.plane.facts.members[0]!, devices };
  w.plane.publish({ members: [owner, ...w.plane.facts.members.slice(1)] });
  await w.heard();
  const connect = async ({ key, principal }: typeof same) => {
    const client = await connectDevice(services.transport.socketPath!, key, principal, hostKey, ["authority"]);
    cleanup.push(() => client.close());
    const list = async () => {
      const answer = await client.call("read", { request: { principal, operation: "workspace.list" } });
      if (!answer.ok) throw Error(answer.reason as string);
      return (answer.result as { workspaces: { workspaceId: string; access: { accessRevision: string } }[] }).workspaces;
    };
    const frames = () => client.frames.filter(row => row.type === "access") as unknown as RemoteAccessFrame[];
    await list();
    return { list, frames };
  };
  const second = await connect(same);
  const hidden = [await connect(limited)];
  if (!personal) hidden.push(await connect({ key: w.people.other.key, principal: principals.other }));
  const before = hidden.map(peer => peer.frames().length);
  const one = await w.workspace("owner");
  const branch = "released", expectedTarget = git(w.repo, "rev-parse", "HEAD");
  git(w.repo, "branch", branch, expectedTarget);
  const create = () => w.operate("owner", "workspace.createFromBranch", null, { branch, expectedTarget });
  const { workspaceId: two } = await w.must<{ workspaceId: string }>(create());
  expect((await create()).ok).toBe(false);
  const rows = await second.list();
  const changed = () => second.frames().flatMap(frame => frame.changed);
  expect(changed()).toEqual([one, two].map(workspaceId => ({
    workspaceId, accessRevision: rows.find(row => row.workspaceId === workspaceId)!.access.accessRevision,
  })));
  expect(services.admin.workspaces!.retire(one, 2)).toBe(false);
  expect(await services.admin.workspaces!.remove(one, 1, { deleteBranch: false, discardChanges: false })).toEqual({ state: "not-retired" });
  expect(second.frames().flatMap(frame => frame.removed)).toEqual([]);
  await admin("retire", one);
  await admin("remove", one);
  expect(services.admin.workspaces!.retire(two, 1)).toBe(true);
  expect(await second.list()).toEqual([]);
  expect(second.frames().flatMap(frame => frame.removed)).toEqual([one, two]);
  expect(changed()).toHaveLength(2);
  for (const peer of hidden) expect(await peer.list()).toEqual([]);
  expect(hidden.map(peer => peer.frames().length)).toEqual(before);
}, 60_000);
