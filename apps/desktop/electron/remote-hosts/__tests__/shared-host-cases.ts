import { randomUUID } from "node:crypto";
import { expect, onTestFinished } from "vitest";
import type Database from "better-sqlite3";
import type { RemoteCapability, RemoteDestination } from "@zeros/protocol/remote-host";
import type { RemoteDirectory } from "@zeros/protocol/remote-directory";
import type { RemoteCallResult } from "../controller";
import type { RemoteHostEvent } from "../../../src/engine/host/adapter";
import { HostDirectoryStore } from "../../../src/engine/host/directory-store";
import { loopbackDirectory } from "../../../src/engine/host/__tests__/directory-fixtures";
import { GRANT } from "./relay-journey-handover";
import { promptFor } from "./scripted-opencode-model";

export const permissions: RemoteCapability[] = [...GRANT, "commit-local", "push-publish"];

type Permission = Extract<RemoteHostEvent, { kind: "permission" }>;
export type Device = {
  accountId: string;
  read(name: string, destination?: RemoteDestination): Promise<RemoteCallResult>;
  operate(name: string, destination: RemoteDestination, params: object): Promise<RemoteCallResult>;
  answer(ask: Permission): Promise<RemoteCallResult>;
  events(): RemoteHostEvent[];
};
type World = {
  hostId: string;
  first: Device;
  second: Device;
  other: Device;
  agentId: string;
  mark?(name: string): void;
  prepareAgent?(): Promise<void>;
};

export function result<T>(reply: RemoteCallResult): T {
  if (!reply.ok) throw new Error("Host refused request: " + reply.reason);
  return reply.result as T;
}

export async function enroll(db: Database.Database, audience: RemoteDirectory["audience"], devices: { accountId: string; controllerKey: string }[]) {
  const machineId = randomUUID(), projectId = randomUUID();
  const plane = await loopbackDirectory(audience, {
    revision: 1, maxAgeMs: 86_400_000,
    machine: { machineId, ownerId: randomUUID(), kind: "organization", trustedPeople: true, offlineHistory: "prohibited" },
    projects: [{ projectId, name: "Project" }],
    members: [...new Set(devices.map(d => d.accountId))].map((accountId, i) => ({
      accountId, name: i ? "Priya" : "Arun", role: "member", trusted: true, fullTerminal: false,
      git: i ? { githubUserId: "2", name: "Priya", email: "priya@example.invalid" } : null,
      projects: [{ projectId, revision: 1, capabilities: permissions, otherWorkspaces: true, workspaceLimit: null }],
      devices: devices.filter(d => d.accountId === accountId).map(d => d.controllerKey),
    })),
  });
  onTestFinished(plane.close);
  new HostDirectoryStore(db).enroll({ machineId, origin: plane.origin, trust: plane.trust, personalOwner: null }, Date.now());
  db.prepare("INSERT INTO host_repository_projects VALUES ('web', ?, 0)").run(projectId);
  return plane;
}

export async function journey({ hostId, first, second, other, agentId, prepareAgent, mark }: World) {
  const create = async (device: Device) => result<{ workspaceId: string }>(await device.operate(
    "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {})).workspaceId;
  const workspaceId = await create(first);
  const privateId = await create(other);
  const workspace = (id: string): RemoteDestination => ({ kind: "workspace", hostId, workspaceId: id });
  const dest = workspace(workspaceId);
  const visible = async (device: Device) => result<{ workspaces: { workspaceId: string }[] }>(
    await device.read("workspace.list")).workspaces.map(row => row.workspaceId).sort();
  for (const [device, own, hidden] of [[first, workspaceId, privateId], [other, privateId, workspaceId]] as const) {
    expect(await visible(device), "private workspace list").toEqual([own]);
    const missing = await device.read("workspace.get", workspace(randomUUID()));
    expect(missing).toMatchObject({ ok: false, reason: "unknown-workspace" });
    expect(await device.read("workspace.get", workspace(hidden)), "guessed private id").toEqual(missing);
  }
  expect(await visible(second), "second device of first person").toEqual([workspaceId]);
  mark?.("privateLists");
  mark?.("guessedIds");
  mark?.("secondDevice");
  const share = async (owner: Device, id: string, recipient?: Device) => {
    const destination = workspace(id);
    const { sharing } = result<{ sharing: { revision: number } }>(await owner.read("workspace.access", destination));
    result(await owner.operate("workspace.share", destination, {
      expectedRevision: sharing.revision, visibility: recipient ? "shared" : "private", accounts: recipient ? [recipient.accountId] : [],
    }));
  };
  await share(other, privateId, first);
  expect(await visible(second)).toEqual([workspaceId, privateId].sort());
  await share(other, privateId);
  expect(await visible(first)).toEqual([workspaceId]);
  await share(first, workspaceId, other);
  mark?.("sharing");
  expect(await visible(other)).toEqual([workspaceId, privateId].sort());
  const denied = await other.operate("workspace.share", dest, { expectedRevision: 2, visibility: "private", accounts: [] });
  expect(denied).toMatchObject({ ok: false, error: { code: "owner-required" } });
  const stale = await first.operate("workspace.share", dest, { expectedRevision: 1, visibility: "private", accounts: [] });
  expect(stale).toMatchObject({ ok: false, error: { code: "access-changed" } });
  mark?.("ownerOnly");
  expect(await visible(other)).toEqual([workspaceId, privateId].sort());
  await prepareAgent?.();
  const chatId = randomUUID();
  result(await first.operate("chats.upsert", dest, { chat: { chatId, title: "Shared work", agentId } }));
  type Receipt = { state: "started"; turnId: string } | { state: "queued"; ahead: number };
  const send = async (device: Device, prompt: string) => result<Receipt>(
    await device.operate("AGENT_PROMPT", dest, { chatId, prompt }));
  const permission = async (device: Device, turnId: string) => {
    const ask = () => device.events().find((event): event is Permission =>
      event.kind === "permission" && event.turnId === turnId && event.chatId === chatId && event.workspaceId === workspaceId);
    await expect.poll(() => {
      if (device.events().some(event => event.kind === "message" && event.state === "dropped")) return "dropped";
      const done = device.events().find(event => event.kind === "done" && event.turnId === turnId);
      if (done?.kind === "done" && !ask()) return done.stopReason;
      return !!ask();
    }, { timeout: 45_000 }).not.toBe(false);
    if (!ask()) throw new Error("Ended before permission " + device.events().map(event =>
      event.kind === "done" ? event.stopReason : event.kind === "update" ? event.update.sessionUpdate : event.kind === "message" ? event.state : event.kind).join(","));
    return ask()!;
  };
  const stop = async (id: string) => expect(result(await first.operate("AGENT_CANCEL", dest, { chatId, turnId: id })))
    .toEqual({ cancelled: true });
  const running = (device: Device) => device.events().filter((event): event is Extract<RemoteHostEvent, { kind: "message" }> =>
    event.kind === "message" && event.chatId === chatId && event.state === "running");
  const sent = await Promise.all([send(first, promptFor("cancel")), send(other, promptFor("deny"))]);
  expect(sent.map(receipt => receipt.state).sort()).toEqual(["queued", "started"]);
  mark?.("concurrentSend");
  const index = sent.findIndex(receipt => receipt.state === "started");
  const winner = sent[index]!;
  if (winner.state !== "started") throw new Error("No running turn");
  await permission(index === 0 ? first : other, winner.turnId);
  await stop(winner.turnId);
  await expect.poll(() => first.events().some(event => event.kind === "done" && event.turnId === winner.turnId)).toBe(true);
  expect(running(first)).toHaveLength(1);
  mark?.("stop");
  const takeover = await send(first, promptFor("allow"));
  if (takeover.state !== "started") throw new Error("The stopper did not get the next turn");
  const ask = await permission(second, takeover.turnId);
  mark?.("takeover");
  expect(running(first).map(event => event.text)).toEqual([promptFor(index === 0 ? "cancel" : "deny"), promptFor("allow")]);
  expect(other.events().some(event => event.kind === "permission" && event.turnId === takeover.turnId)).toBe(false);
  expect((await other.answer(ask)).ok).toBe(false);
  expect(result(await second.answer(ask))).toMatchObject({ answered: true });
  mark?.("permission");
  await expect.poll(() => running(first).length, { timeout: 45_000 }).toBe(3);
  const next = running(first)[2]!;
  expect(next.sender.accountId).toBe(index === 0 ? other.accountId : first.accountId);
  expect(next.sender.name).toBe(index === 0 ? "Priya" : "Arun");
  expect(next.text).toBe(promptFor(index === 0 ? "deny" : "cancel"));
  mark?.("sender");
  await permission(index === 0 ? other : second, next.turnId!);
  await stop(next.turnId!);
  await expect.poll(() => first.events().some(event => event.kind === "done" && event.turnId === next.turnId), { timeout: 10_000 }).toBe(true);
  const last = await send(other, promptFor("revoke"));
  if (last.state !== "started") throw new Error("The other person could not take over");
  const revokedTurn = last.turnId;
  const pending = await permission(other, revokedTurn);
  await share(first, workspaceId);
  await expect.poll(() => first.events().some(event => event.kind === "done" &&
    event.turnId === revokedTurn && event.stopReason === "interrupted"), { timeout: 10_000 }).toBe(true);
  expect((await other.answer(pending)).ok).toBe(false);
  expect(await visible(other)).toEqual([privateId]);
  expect(await other.read("workspace.get", dest)).toMatchObject({ ok: false, reason: "unknown-workspace" });
  mark?.("unshare");
  return { dest, workspaceId, privateId, chatId, send, permission, stop, running, share, visible };
}
