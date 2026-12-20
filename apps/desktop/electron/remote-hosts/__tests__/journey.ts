// The full fixture journey through an SSH carrier: v2 device admission,
// pairing, the owner's approval on the host, worktree creation, a permitted
// edit, the bounded diff, and a reconnect that resyncs from the host. Shared
// by the fake-ssh relay test and the loopback sshd test, so both prove the
// same thing over different carriers.

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect } from "vitest";
import type { RemoteDestination, RemotePrincipal } from "@zeros/protocol/remote-host";
import {
  remoteComparisonCode, signRemoteAdmission, signRemotePairConfirm, signRemotePairRequest,
  verifyRemotePairOffer, verifyRemotePairVerdict, verifyRemoteWelcome,
  type RemoteChallenge, type RemoteDeviceSigner, type RemoteIntroduction,
} from "@zeros/protocol/remote-pairing";
import { callHostAdmin, type HostStatus } from "../../../src/engine/host/admin-channel";
import { runHostCli } from "../../../src/engine/host/cli";
import { generateDeviceKey, newRemoteNonce, nodeRemoteCrypto as crypto } from "../../../src/engine/host/device-keys";
import { FIXTURE_EDIT_CONTENT } from "../../../src/engine/host/fixture-provider";
import { hostProfileLayout } from "../../../src/engine/host/profile";
import { gitWorktrees, remoteRequest, type ProvisionedHost } from "../../../src/engine/host/__tests__/host-process-fixtures";
import { Client, type EventFrame } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import type { SshCarrierConnection, SshCarrierEvidence } from "../ssh-carrier";

const SLOW = 20_000;

export interface CarrierSession {
  client: Client;
  connection: SshCarrierConnection;
}

/** Opens a fresh carrier connection, as the controller would for each attempt. */
export type OpenCarrier = () => CarrierSession | { evidence: SshCarrierEvidence };

/** Runs `zeros host start` in this process until the returned end is called. */
export async function startServedHost(profile: string) {
  let stop!: () => void;
  const stopped = new Promise<void>(resolve => (stop = resolve));
  let ready!: (status: HostStatus) => void;
  const readyAt = new Promise<HostStatus>(resolve => (ready = resolve));
  const err: string[] = [];
  const exit = runHostCli(["start", "--profile", profile], {
    io: { out: () => undefined, err: line => err.push(line) },
    untilStopped: () => stopped,
    onReady: ready,
  });
  const status = await Promise.race([readyAt, exit.then(code => {
    throw new Error(`host start exited ${code}: ${err.join("\n")}`);
  })]);
  let ended: Promise<number> | null = null;
  return { status, end: () => (ended ??= (stop(), exit)) };
}

function opened(open: OpenCarrier): CarrierSession {
  const session = open();
  if ("evidence" in session) throw new Error(`carrier refused: ${session.evidence.kind}`);
  return session;
}

async function closeSession(session: CarrierSession): Promise<SshCarrierEvidence> {
  session.connection.close();
  return session.connection.ended;
}

export async function introduce(client: Client, mode: "pair" | "admit") {
  const intro: RemoteIntroduction = { type: "introduce", protocol: "zeros.remote", mode, versions: [2], nonce: newRemoteNonce() };
  client.send(intro);
  const challenge = await client.waitFor(frame => frame.type === "challenge", SLOW) as unknown as RemoteChallenge;
  return { intro, challenge };
}

export async function reviewOnHost(profile: string, answers: string[]) {
  const pending = answers.slice();
  return runHostCli(["pairing", "review", "--profile", profile], {
    io: { out: () => undefined, err: () => undefined },
    prompt: async () => pending.shift() ?? "",
  });
}

export async function waitConfirmed(profile: string) {
  for (let i = 0; i < 400; i += 1) {
    const listed = await callHostAdmin(hostProfileLayout(profile).root, { op: "pairing.pending" });
    if (listed.ok && "pairings" in listed && listed.pairings[0]?.state === "confirmed") return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("The pairing was never confirmed.");
}

/** Pairs a new controller key through the carrier; the owner approves on the host by typing its code. */
export async function pairThrough(open: OpenCarrier, host: ProvisionedHost, key: RemoteDeviceSigner) {
  const session = opened(open);
  const { client } = session;
  const { intro, challenge } = await introduce(client, "pair");
  const signed = signRemotePairRequest(crypto, key, intro, challenge, null, "Studio Mac");
  if (!signed.ok) throw new Error(signed.reason);
  client.send(signed.request);
  const offer = verifyRemotePairOffer(crypto, challenge.hostKey, signed.transcript, await client.waitFor(frame => frame.type === "pair-offer", SLOW));
  if (!offer.ok) throw new Error(offer.reason);
  client.send(signRemotePairConfirm(crypto, key, signed.transcript, offer.pairingId));
  await waitConfirmed(host.profile);
  const code = remoteComparisonCode(crypto, signed.transcript, offer.pairingId);
  expect(await reviewOnHost(host.profile, [code, "read create-workspace run-agent edit", "yes"])).toBe(0);
  const verdict = verifyRemotePairVerdict(crypto, challenge.hostKey, signed.transcript, offer.pairingId,
    await client.waitFor(frame => frame.type === "pair-verdict", SLOW));
  if (!verdict.ok || verdict.verdict.kind !== "approved") throw new Error("pairing was not approved");
  expect(verdict.verdict.grant.repositories).toEqual({ web: ["read", "create-workspace", "run-agent", "edit"] });
  expect(await closeSession(session)).toMatchObject({ kind: "ended" });
  return { controllerId: verdict.verdict.controllerId, pin: { hostId: host.identity.hostId, profileId: host.identity.profileId, hostKey: challenge.hostKey } };
}

/** Admits a paired controller with v2 device admission through the carrier. */
export async function admitThrough(
  open: OpenCarrier, key: RemoteDeviceSigner, controllerId: string, pin: { hostId: string; profileId: string; hostKey: string },
) {
  const session = opened(open);
  const { client } = session;
  const { intro, challenge } = await introduce(client, "admit");
  const signed = signRemoteAdmission(crypto, key, intro, challenge, pin, controllerId);
  if (!signed.ok) throw new Error(signed.reason);
  client.send(signed.hello);
  const reply = await client.waitFor(frame => frame.type === "welcome", SLOW);
  const welcome = verifyRemoteWelcome(crypto, pin, signed.transcript, controllerId, reply);
  if (!welcome.ok) throw new Error(welcome.reason);
  const principal = welcome.principal as RemotePrincipal;
  const destination = (kind: "repository" | "workspace", id: string): RemoteDestination =>
    kind === "repository" ? { kind, hostId: principal.hostId, repositoryId: id } : { kind, hostId: principal.hostId, workspaceId: id };
  const operate = async (name: string, target: RemoteDestination, params: Record<string, unknown>) => {
    const { request, params: body } = remoteRequest(principal, name, target, params);
    const result = await client.call("operate", { request, params: body }, SLOW);
    if (!result.ok) throw new Error(`${name} refused: ${result.reason}`);
    return result.result as Record<string, unknown>;
  };
  const read = (name: string, workspaceId: string, params: Record<string, unknown> = {}) =>
    client.call("read", { request: { principal, operation: name, destination: destination("workspace", workspaceId), params } }, SLOW);
  return { session, client, principal, destination, operate, read };
}

/**
 * The whole journey. Returns what a later step (such as host-not-running)
 * may need.
 */
export async function runCarrierJourney(open: OpenCarrier, host: ProvisionedHost) {
  const key = generateDeviceKey().signer;
  const { controllerId, pin } = await pairThrough(open, host, key);

  const a = await admitThrough(open, key, controllerId, pin);
  expect((await a.client.call("resume", {}, SLOW)).ok).toBe(true);
  const { workspaceId } = await a.operate("workspace.create", a.destination("repository", "web"), {}) as { workspaceId: string };
  const worktrees = gitWorktrees(host.repo);
  expect(worktrees).toHaveLength(1);
  const chatId = randomUUID();
  await a.operate("chats.upsert", a.destination("workspace", workspaceId), { chat: { chatId } });
  const { turnId } = await a.operate("AGENT_PROMPT", a.destination("workspace", workspaceId), { chatId, prompt: "fix it" }) as { turnId: string };
  const permission = (await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "permission", SLOW) as unknown as EventFrame)
    .event as { requestId: string; resolverEpoch: number };
  expect(await a.client.call("answer", {
    request: {
      principal: a.principal,
      answer: { destination: { hostId: a.principal.hostId, workspaceId }, requestId: permission.requestId, resolverEpoch: permission.resolverEpoch, turnId, kind: "permission" },
      response: { decision: "allow" },
    },
  }, SLOW)).toEqual({ ok: true, result: { answered: true } });
  await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done", SLOW);
  // The edit landed in the workspace's own worktree, and nowhere else.
  expect(fs.readFileSync(path.join(worktrees[0]!, "README.md"), "utf8")).toBe(FIXTURE_EDIT_CONTENT);
  expect(fs.readFileSync(path.join(host.repo, "README.md"), "utf8")).toBe("x\n");
  const diff = await a.read("git.diff", workspaceId) as { ok: true; result: { files: Array<{ path: string }>; patch: string; truncated: boolean } };
  expect(diff.ok).toBe(true);
  expect(diff.result.files).toEqual([{ path: "README.md", additions: 1, deletions: 1 }]);
  expect(diff.result.patch).toContain(`+${FIXTURE_EDIT_CONTENT.trim()}`);
  expect(JSON.stringify(diff)).not.toContain(worktrees[0]!);
  const firstEvidence = await closeSession(a.session);
  expect(firstEvidence).toMatchObject({ kind: "ended" });

  // Reconnect through a new carrier: admitted again, and the host's own record resyncs it.
  const b = await admitThrough(open, key, controllerId, pin);
  const snapshot = await b.client.call("snapshot", {}, SLOW) as { ok: true; result: { workspaces: Array<{ workspaceId: string }>; transcripts: Array<{ chatId: string; entries: Array<{ kind: string; text?: string }> }> } };
  expect(snapshot.ok).toBe(true);
  expect(snapshot.result.workspaces.map(workspace => workspace.workspaceId)).toEqual([workspaceId]);
  const restored = snapshot.result.transcripts.find(entry => entry.chatId === chatId)!;
  expect(restored.entries[0]).toMatchObject({ kind: "user", text: "fix it" });
  expect(restored.entries.at(-1)).toMatchObject({ kind: "done" });
  expect(restored.entries.some(entry => entry.kind === "gap")).toBe(false);
  const again = await b.read("git.diff", workspaceId) as { ok: true; result: unknown };
  expect(again).toEqual(diff);
  await closeSession(b.session);
  return { key, controllerId, pin, workspaceId };
}
