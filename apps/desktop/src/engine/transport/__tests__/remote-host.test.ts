import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_BRIDGE_FRAME_BYTES } from "@zeros/protocol/schemas";
import type { RemoteHostEvent } from "../../host/adapter";
import { createHostAdmin } from "../../host/admin";
import { prepareControllerSocket, RemoteHostSocketError } from "../remote-host";
import {
  admitted, answerRequest, Client, FULL, helloFrame, operation, ScriptedPort, settle, startHarness, startTurn,
  tempDir, uuid, workspaceDestination, type EventFrame, type Harness,
} from "./remote-host-fixtures";

type Permission = Extract<RemoteHostEvent, { kind: "permission" }>;

const harnesses: Harness[] = [];
const clients: Client[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const h of harnesses.splice(0)) {
    await h.transport.stop();
    h.db.close();
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function host(options: Parameters<typeof startHarness>[1] = {}, dir?: string) {
  const root = dir ?? tempDir();
  if (!dir) dirs.push(root);
  const h = await startHarness(root, options);
  harnesses.push(h);
  return h;
}

async function connect(h: Harness) {
  const client = await Client.connect(h.socketPath);
  clients.push(client);
  return client;
}

async function admit(h: Harness, controllerId: string, secret: string) {
  const session = await admitted(h, controllerId, secret);
  clients.push(session.client);
  return session;
}

async function stop(h: Harness) {
  harnesses.splice(harnesses.indexOf(h), 1);
  await h.transport.stop();
  h.db.close();
}

const permissionOf = (client: Client) =>
  client.waitFor<EventFrame>(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "permission");

describe("remote host transport: admission", () => {
  it("closes an unauthenticated, garbage, misaddressed or badly credentialed first frame without writing a byte or registering", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const c = h.controllers.issue({ repositories: { web: FULL } });
    const revoked = h.controllers.issue({ repositories: { web: FULL } });
    h.controllers.revoke(revoked.controllerId);
    const cases: Array<[string, (client: Client) => void]> = [
      ["garbage bytes", client => client.raw(Buffer.from("GET / HTTP/1.1\r\n\r\n"))],
      ["not JSON", client => client.raw(Buffer.concat([Buffer.from([0, 0, 0, 3]), Buffer.from("{{{")])) ],
      ["hello without a credential", client => client.send({ type: "hello", hello: helloFrame(a.controllerId, "x").hello, controllerId: a.controllerId })],
      ["bare gate 0 hello", client => client.send({ protocol: "zeros.remote", versions: [1] })],
      ["an operation first", client => client.send({ type: "operate", id: "1", request: {} })],
      ["a resume first", client => client.send({ type: "resume", id: "1" })],
      ["wrong secret", client => client.send(helloFrame(a.controllerId, "A".repeat(43)))],
      ["another controller's secret", client => client.send(helloFrame(c.controllerId, a.secret))],
      ["unknown controller", client => client.send(helloFrame(uuid(77), a.secret))],
      ["revoked controller", client => client.send(helloFrame(revoked.controllerId, revoked.secret))],
      ["wrong profile", client => client.send(helloFrame(a.controllerId, a.secret, { hello: { ...helloFrame("", "").hello, profileId: uuid(9) } }))],
      ["no common version", client => client.send(helloFrame(a.controllerId, a.secret, { hello: { ...helloFrame("", "").hello, versions: [7] } }))],
      ["uppercase controller id", client => client.send(helloFrame(a.controllerId.toUpperCase(), a.secret))],
      ["extra fields", client => client.send({ ...helloFrame(a.controllerId, a.secret), admin: true })],
    ];
    for (const [name, write] of cases) {
      const client = await connect(h);
      write(client);
      await client.done;
      expect(client.bytes, name).toBe(0);
      expect(h.transport.connected(a.controllerId), name).toBe(0);
    }
  });

  it("delivers nothing to a connection that has not authenticated, and drops it after the handshake timeout", async () => {
    const h = await host({ handshakeTimeoutMs: 150 });
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const owner = await admit(h, a.controllerId, a.secret);
    expect((await owner.client.call("resume", {})).ok).toBe(true);
    const silent = await connect(h);
    await settle();
    const { turnId } = await startTurn(owner.client, owner.principal, "web");
    h.port.text(turnId, "hello");
    await owner.client.waitFor(frame => frame.type === "event");
    await silent.done;
    expect(silent.bytes).toBe(0);
  });

  it("admits a good credential with a welcome the controller can verify, and binds the session to the authenticated principal", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const { client, principal } = await admit(h, a.controllerId, a.secret);
    expect(principal).toEqual({ hostId: h.controllers.grant(a.controllerId)!.hostId, profileId: a.grant.profileId, controllerId: a.controllerId, grantEpoch: 1 });
    const welcome = client.frames[0];
    expect(welcome).toMatchObject({ type: "welcome", version: 1, bootId: h.bootId });
    expect(JSON.stringify(welcome)).not.toContain(a.secret);
    expect(h.transport.connected(a.controllerId)).toBe(1);
  });

  it("never lets a controller reach administration: admin frames close the connection and change nothing", async () => {
    const h = await host();
    const admin = createHostAdmin({ controllers: h.controllers, repositories: {
      confirmGithub: () => { throw new Error("Controller reached host administration"); }, suggestedGithub: () => null,
      approve: () => "", retire: () => false, list: () => [], preparations: { chosen: () => ({ folder: null, usable: false }), setFolder: () => null },
    } });
    const a = admin.issueController({ repositories: { web: FULL } });
    const b = admin.issueController({ repositories: { api: FULL } });
    const before = admin.listControllers();
    for (const frame of [
      { type: "revoke", id: "1", controllerId: b.controllerId },
      { type: "issue", id: "1", repositories: { web: FULL } },
      { type: "grant", id: "1", controllerId: a.controllerId, repositories: { api: FULL } },
      { type: "approve", id: "1", repositoryId: "secret", root: "/" },
      { type: "repositories.github", id: "1", repositoryId: "web", project: "other/repo" },
      { type: "preparation.allow", id: "1", controllerId: a.controllerId, preparation: { sources: ["https://git.example"], capabilities: FULL } },
      { type: "operate", id: "1", request: {}, admin: true },
    ]) {
      const { client } = await admit(h, a.controllerId, a.secret);
      client.send(frame);
      await client.done;
    }
    // Administration names are not operations either.
    const { client, principal } = await admit(h, a.controllerId, a.secret);
    for (const name of ["host.grants.revoke", "host.controllers.issue", "host.repositories.approve"]) {
      const refused = await client.call("operate", operation(principal, name, { kind: "repository", hostId: principal.hostId, repositoryId: "web" }, {}));
      expect(refused).toEqual({ ok: false, reason: "unknown-operation" });
    }
    expect(admin.listControllers()).toEqual(before);
  });

  it("closes a connection whose frame is over the size limit, before or after authentication", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const header = Buffer.alloc(4);
    header.writeUInt32BE(MAX_BRIDGE_FRAME_BYTES + 1, 0);
    const early = await connect(h);
    early.raw(header);
    await early.done;
    expect(early.bytes).toBe(0);

    const { client } = await admit(h, a.controllerId, a.secret);
    client.raw(header);
    await client.done;
    expect(h.transport.connected(a.controllerId)).toBe(0);

    const empty = await connect(h);
    empty.raw(Buffer.alloc(4));
    await empty.done;
    expect(empty.bytes).toBe(0);
  });
});

it("refuses an oversized read result without losing the remote session", async () => {
  const h = await host();
  const a = h.controllers.issue({ repositories: { web: FULL } });
  const { client, principal } = await admit(h, a.controllerId, a.secret);
  const { workspaceId } = await startTurn(client, principal, "web");
  // A real checkout truncates much earlier. Force the frame boundary here.
  h.port.diff = async () => ({ files: [], patch: "x".repeat(MAX_BRIDGE_FRAME_BYTES), truncated: false });
  const request = { principal, operation: "git.diff", destination: workspaceDestination(workspaceId), params: {} };
  expect(await client.call("read", { request }, 10_000)).toEqual({ ok: false, reason: "failed" });
  expect((await client.call("read", { request: { principal, operation: "workspace.list" } })).ok).toBe(true);
});

describe("remote host transport: operation status", () => {
  it("answers a status frame from the receipt without claiming, creating or starting anything", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    const turn = await startTurn(A.client, A.principal, "web");
    const starts = h.port.starts;
    const workspaces = h.port.workspaces.size;
    expect(await A.client.call("status", turn.prompt)).toEqual({ ok: true, result: { state: "succeeded", result: { turnId: turn.turnId } } });
    const unsent = operation(A.principal, "AGENT_PROMPT", workspaceDestination(turn.workspaceId), { chatId: turn.chatId, prompt: "again" });
    expect(await A.client.call("status", unsent)).toEqual({ ok: true, result: { state: "unconfirmed", operationId: (unsent.request as { operationId: string }).operationId } });
    expect(h.port.starts).toBe(starts);
    expect(h.port.workspaces.size).toBe(workspaces);
    // The unsent operation is still new: sending it now runs it exactly once.
    expect((await A.client.call("operate", unsent)).ok).toBe(true);
    expect(h.port.starts).toBe(starts + 1);
  });
});

describe("remote host transport: events", () => {
  it("never shows one controller another repository's events, and sends prompts only to the turn's owner", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const b = h.controllers.issue({ repositories: { api: FULL } });
    const reader = h.controllers.issue({ repositories: { web: ["read", "run-agent"] } });
    const A = await admit(h, a.controllerId, a.secret);
    const B = await admit(h, b.controllerId, b.secret);
    const R = await admit(h, reader.controllerId, reader.secret);
    for (const session of [A, B, R]) expect((await session.client.call("resume", {})).ok).toBe(true);

    const turn = await startTurn(A.client, A.principal, "web");
    h.port.text(turn.turnId, "Looking at the workspace.");
    h.port.permission(turn.turnId);
    const bTurn = await startTurn(B.client, B.principal, "api");
    h.port.text(bTurn.turnId, "api only");
    await permissionOf(A.client);
    await B.client.waitFor(frame => frame.type === "event");
    await R.client.waitFor(frame => frame.type === "event");
    await settle();

    expect(A.client.events().map(frame => frame.event.kind)).toEqual(["text", "permission"]);
    expect(B.client.events().map(frame => frame.event.kind)).toEqual(["text"]);
    expect(B.client.events().every(frame => frame.event.workspaceId === bTurn.workspaceId)).toBe(true);
    expect(R.client.events().map(frame => frame.event.kind)).toEqual(["text"]);
    expect(R.client.events()[0].event.turnId).toBe(turn.turnId);
    // Every cursor names its own recipient.
    for (const [session, id] of [[A, a.controllerId], [B, b.controllerId], [R, reader.controllerId]] as const)
      expect(session.client.events().every(frame => frame.cursor.controllerId === id)).toBe(true);
  });

  it("keeps a turn running when its controller drops, replays from its cursor, and lets only the owner answer, once", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const b = h.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.text(turn.turnId, "one");
    const first = await A.client.waitFor<EventFrame>(frame => frame.type === "event");
    await A.client.close();
    await settle();
    expect(h.transport.connected(a.controllerId)).toBe(0);

    // The turn keeps running while nobody owning it is connected.
    expect(h.port.turns.get(turn.turnId)?.running).toBe(true);
    expect(h.port.cancels).toEqual([]);
    h.port.text(turn.turnId, "two");
    h.port.permission(turn.turnId);

    // Another controller with the same repository can neither see nor answer the prompt.
    const B = await admit(h, b.controllerId, b.secret);
    expect((await B.client.call("resume", {})).ok).toBe(true);
    const hidden = h.adapter as unknown as { pending: Map<string, Permission & { requestId: string }> };
    const pending = [...hidden.pending.values()][0];
    const prompt: Permission = {
      kind: "permission", workspaceId: turn.workspaceId, chatId: turn.chatId, turnId: turn.turnId,
      requestId: pending.requestId, resolverEpoch: 1, expiresAt: 0, title: "",
    };
    expect(await B.client.call("answer", answerRequest(B.principal, prompt))).toEqual({ ok: false, reason: "not-turn-owner" });

    // A comes back with its cursor and gets exactly what it missed.
    const again = await admit(h, a.controllerId, a.secret);
    const resumed = await again.client.call("resume", { bootId: h.bootId, cursor: first.cursor });
    expect(resumed).toMatchObject({ ok: true, result: { replayed: 2 } });
    const replayed = again.client.events();
    expect(replayed.map(frame => frame.event.kind)).toEqual(["text", "permission"]);
    expect(replayed.map(frame => frame.cursor.sequence)).toEqual([first.cursor.sequence + 1, first.cursor.sequence + 2]);
    const raised = replayed[1].event as Permission;

    expect(await again.client.call("answer", answerRequest(again.principal, raised))).toEqual({ ok: true, result: { answered: true } });
    expect(await again.client.call("answer", answerRequest(again.principal, raised))).toEqual({ ok: false, reason: "wrong-request" });
    expect(h.port.answers).toHaveLength(1);

    h.port.finish(turn.turnId);
    await again.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done");
  });

  it("finishes a turn whose owner dropped mid-turn and delivers it to a second granted controller from that controller's own cursor, and to no ungranted one", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const b = h.controllers.issue({ repositories: { web: ["read"] } });
    const c = h.controllers.issue({ repositories: { api: FULL } });
    const B = await admit(h, b.controllerId, b.secret);
    const C = await admit(h, c.controllerId, c.secret);
    for (const session of [B, C]) expect((await session.client.call("resume", {})).ok).toBe(true);
    const A = await admit(h, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.text(turn.turnId, "started");
    await A.client.waitFor<EventFrame>(frame => frame.type === "event");
    const bSeen = await B.client.waitFor<EventFrame>(frame => frame.type === "event");
    expect(bSeen.cursor.controllerId).toBe(b.controllerId);
    await B.client.close();

    // A drops mid-turn; the turn keeps running and completes with nobody connected who started it.
    await A.client.close();
    await settle();
    expect(h.port.turns.get(turn.turnId)?.running).toBe(true);
    expect(h.port.cancels).toEqual([]);
    h.port.text(turn.turnId, "finished the edit");
    h.port.finish(turn.turnId);
    expect(h.port.turns.get(turn.turnId)?.running).toBe(false);

    // B resumes from its own cursor and reads the rest of the completed turn.
    const back = await admit(h, b.controllerId, b.secret);
    expect(await back.client.call("resume", { bootId: h.bootId, cursor: bSeen.cursor }))
      .toMatchObject({ ok: true, result: { replayed: 2 } });
    const rest = back.client.events();
    expect(rest.map(frame => frame.event.kind)).toEqual(["text", "done"]);
    expect(rest.every(frame => frame.event.turnId === turn.turnId && frame.cursor.controllerId === b.controllerId)).toBe(true);
    expect(rest.map(frame => frame.cursor.sequence)).toEqual([bSeen.cursor.sequence + 1, bSeen.cursor.sequence + 2]);

    // C, granted only another repository, saw nothing of it while connected or after.
    await settle();
    expect(C.client.events()).toEqual([]);
    expect(await C.client.call("read", { request: { principal: C.principal, operation: "chats.list", destination: workspaceDestination(turn.workspaceId) } }))
      .toMatchObject({ ok: false });
  });

  it("stops delivery the moment a controller is revoked, closes its connections and refuses its stale answer", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const watcher = h.controllers.issue({ repositories: { web: ["read"] } });
    const A = await admit(h, a.controllerId, a.secret);
    const W = await admit(h, watcher.controllerId, watcher.secret);
    for (const session of [A, W]) expect((await session.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.permission(turn.turnId);
    const raised = (await permissionOf(A.client)).event as Permission;
    const bytesBefore = A.client.bytes;

    h.controllers.revoke(a.controllerId);
    // Closed synchronously with the revocation, before anything else is published.
    expect(h.transport.connected(a.controllerId)).toBe(0);
    h.port.text(turn.turnId, "after revocation");
    await A.client.done;
    await W.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "text");
    expect(A.client.bytes).toBe(bytesBefore);

    // The stale answer is refused, and the credential no longer admits.
    expect(await h.adapter.answer(A.principal, answerRequest(A.principal, raised).request)).toEqual({ ok: false, reason: "revoked" });
    expect(h.port.answers).toEqual([]);
    const retry = await connect(h);
    retry.send(helloFrame(a.controllerId, a.secret));
    await retry.done;
    expect(retry.bytes).toBe(0);
  });

  it("closes sessions admitted under a grant that changed, and starts the new epoch from a fresh stream", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.text(turn.turnId, "under epoch 1");
    const old = await A.client.waitFor<EventFrame>(frame => frame.type === "event");

    h.controllers.regrant(a.controllerId, { repositories: { web: ["read"] } });
    expect(h.transport.connected(a.controllerId)).toBe(0);
    await A.client.done;

    const next = await admit(h, a.controllerId, a.secret);
    expect(next.principal.grantEpoch).toBe(2);
    expect(await next.client.call("resume", { bootId: h.bootId, cursor: old.cursor })).toEqual({ ok: false, reason: "snapshot-required" });
    // Relabeling the old cursor with the new epoch replays nothing buffered under epoch 1.
    expect(await next.client.call("resume", { bootId: h.bootId, cursor: { ...old.cursor, grantEpoch: 2 } }))
      .toMatchObject({ ok: true, result: { replayed: 0 } });
    // The turn started under epoch 1: its prompt is never offered to the new epoch.
    h.port.permission(turn.turnId);
    h.port.text(turn.turnId, "under epoch 2");
    await next.client.waitFor(frame => frame.type === "event");
    expect(next.client.events().map(frame => frame.event.kind)).toEqual(["text"]);
  });

  it("refuses a cursor from before a restart even once the new run's sequence numbers overlap it", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const clock = { now: 1_800_000_000_000 };
    const first = await host({ clock }, dir);
    const a = first.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(first, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    first.port.text(turn.turnId, "first run");
    const old = await A.client.waitFor<EventFrame>(frame => frame.type === "event");
    expect(old.cursor.bootId).toBe(first.bootId);
    await A.client.close();
    await stop(first);

    const port = new ScriptedPort();
    port.workspaces = first.port.workspaces;
    port.chats = first.port.chats;
    const second = await host({ clock, port }, dir);
    const B = await admit(second, a.controllerId, a.secret);
    expect((await B.client.call("resume", {})).ok).toBe(true);
    const prompt = operation(B.principal, "AGENT_PROMPT", workspaceDestination(turn.workspaceId), { chatId: turn.chatId, prompt: "again" });
    const started = await B.client.call("operate", prompt);
    if (!started.ok) throw new Error(`prompt refused: ${started.reason}`);
    const nextTurn = (started.result as { turnId: string }).turnId;
    for (const text of ["one", "two", "three"]) second.port.text(nextTurn, text);
    await B.client.waitFor<EventFrame>(frame => frame.type === "event" && (frame as unknown as EventFrame).cursor.sequence >= old.cursor.sequence + 2);
    await B.client.close();

    // The old cursor's number now names a later event of this run; it is still refused.
    const again = await admit(second, a.controllerId, a.secret);
    expect(await again.client.call("resume", { bootId: second.bootId, cursor: old.cursor })).toEqual({ ok: false, reason: "snapshot-required" });
    expect(await again.client.call("resume", { bootId: second.bootId, cursor: { ...old.cursor, bootId: second.bootId } }))
      .toMatchObject({ ok: true, result: { bootId: second.bootId } });
    await settle();
    expect(again.client.events().map(frame => frame.event.kind)).toContain("text");
  });

  it("refuses a cursor from before a restart and keeps receipts across it", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const clock = { now: 1_800_000_000_000 };
    const first = await host({ clock }, dir);
    const a = first.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(first, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    first.port.text(turn.turnId, "before restart");
    const seen = await A.client.waitFor<EventFrame>(frame => frame.type === "event");
    await A.client.close();
    await stop(first);

    const port = new ScriptedPort();
    port.workspaces = first.port.workspaces;
    port.chats = first.port.chats;
    const second = await host({ clock, port }, dir);
    expect(second.bootId).not.toBe(first.bootId);
    const again = await admit(second, a.controllerId, a.secret);
    expect(await again.client.call("resume", { bootId: first.bootId, cursor: seen.cursor })).toEqual({ ok: false, reason: "snapshot-required" });
    expect(await again.client.call("resume", { bootId: second.bootId, cursor: seen.cursor })).toEqual({ ok: false, reason: "snapshot-required" });
    expect((await again.client.call("resume", {})).ok).toBe(true);

    // The prompt's receipt survived: the same operation id replays without starting the agent again.
    const replay = await again.client.call("operate", turn.prompt);
    expect(replay).toEqual({ ok: true, result: { turnId: turn.turnId }, replayed: true });
    expect(port.starts).toBe(0);
  });

  it("bounds a prompt's expiry by the grant, never extends it on reconnect, and ends the turn once it passes", async () => {
    const clock = { now: 1_800_000_000_000 };
    const h = await host({ clock });
    const tenMinutes = 10 * 60_000;
    const a = h.controllers.issue({ repositories: { web: FULL }, expiresAt: clock.now + tenMinutes });
    const unbounded = h.controllers.issue({ repositories: { api: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    const U = await admit(h, unbounded.controllerId, unbounded.secret);
    for (const session of [A, U]) expect((await session.client.call("resume", {})).ok).toBe(true);

    const uTurn = await startTurn(U.client, U.principal, "api");
    h.port.permission(uTurn.turnId);
    expect(((await permissionOf(U.client)).event as Permission).expiresAt).toBe(clock.now + 30 * 60_000);
    // A provider deadline sooner than the default wins too.
    const uTurn2 = await startTurn(U.client, U.principal, "api");
    h.port.permission(uTurn2.turnId, "Run tests", clock.now + 60_000);
    await U.client.waitFor(frame => frame.type === "event" && ((frame as unknown as EventFrame).event as Permission).title === "Run tests");
    expect((U.client.events().at(-1)!.event as Permission).expiresAt).toBe(clock.now + 60_000);

    const turn = await startTurn(A.client, A.principal, "web");
    h.port.permission(turn.turnId);
    const raised = (await permissionOf(A.client)).event as Permission;
    expect(raised.expiresAt).toBe(clock.now + tenMinutes);

    await A.client.close();
    const start = clock.now;
    clock.now += 5 * 60_000;
    const again = await admit(h, a.controllerId, a.secret);
    expect((await again.client.call("resume", { bootId: h.bootId, cursor: { ...again.principal, bootId: h.bootId, sequence: 0 } })).ok).toBe(true);
    const replayed = (await permissionOf(again.client)).event as Permission;
    expect(replayed).toEqual(raised);

    // Past its expiry the owner's answer is refused and the turn is ended, never answered in its place.
    const deadlinePrompt = U.client.events().at(-1)!.event as Permission;
    expect(await U.client.call("answer", answerRequest(U.principal, deadlinePrompt))).toEqual({ ok: false, reason: "expired" });
    expect(h.port.cancels).toEqual([uTurn2.turnId]);
    await U.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done");

    // The sweep ends the rest the same way once their time passes.
    clock.now = start + 30 * 60_000;
    expect(await h.adapter.expirePending()).toBe(2);
    expect(h.port.cancels.sort()).toEqual([uTurn.turnId, uTurn2.turnId, turn.turnId].sort());
    expect(h.port.answers).toEqual([]);
  });

  it("still accepts Stop when the ordinary request window is full", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const { client, principal } = await admit(h, a.controllerId, a.secret);
    const { chatId, turnId, workspaceId } = await startTurn(client, principal, "web");
    const { release } = h.port.holdGets();
    const destination = workspaceDestination(workspaceId);
    const reads = Promise.allSettled(Array.from({ length: 32 }, () =>
      client.call("read", { request: { principal, operation: "workspace.get", destination } })));
    try {
      expect(await client.call("operate", operation(principal, "AGENT_CANCEL", destination, { chatId, turnId })))
        .toEqual({ ok: true, result: { cancelled: true } });
    } finally {
      release();
      await reads;
    }
  });

  it("offers a live permission to another device of the sender and rechecks its account on replay", async () => {
    const command: typeof FULL = [...FULL, "edit", "terminal"];
    const accounts = new Map<string, string>();
    const h = await host({ access: {
      machine: { kind: "organization", id: "org" },
      member: id => ({ accountId: accounts.get(id)!, projectId: "project", epoch: h.controllers.grant(id)!.epoch,
        trustedMachine: true, otherWorkspaces: true, capabilities: command }),
      refusal: () => null,
      launchFacts: () => ({ machine: "organization", person: { trusted: true, fullTerminal: false }, fullTerminalAccepted: false, isolatedTerminal: "none", owns: true, untrustedCanEdit: false }),
      sharing: () => ({ owner: uuid(41), projectId: "project", visibility: "project", sharedWith: [],
        creator: { accountId: uuid(41), device: null } }),
    } });
    const a = h.controllers.issue({ repositories: { web: command } });
    const b = h.controllers.issue({ repositories: { web: command } });
    h.controllers.regrant(b.controllerId, { repositories: { web: command } });
    accounts.set(a.controllerId, uuid(41));
    accounts.set(b.controllerId, uuid(41));
    const A = await admit(h, a.controllerId, a.secret);
    const B = await admit(h, b.controllerId, b.secret);
    await B.client.call("resume", {});
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.text(turn.turnId, "before");
    h.port.permission(turn.turnId);
    await B.client.call("pending", {});
    const live = B.client.events();
    expect(live.map(frame => frame.event.kind)).toEqual(["text", "permission"]);
    await B.client.close();
    accounts.set(b.controllerId, uuid(42));
    const reconnect = await admit(h, b.controllerId, b.secret);
    expect(await reconnect.client.call("resume", { bootId: h.bootId, cursor: live[0]!.cursor }))
      .toMatchObject({ ok: true, result: { replayed: 0 } });
    expect(reconnect.client.events()).toEqual([]);
  });

  it("never buffers hidden events or replays a shared workspace after its owner makes it private", async () => {
    let visibility: "project" | "private" = "project";
    let owner = "";
    const h = await host({ access: {
      machine: { kind: "organization", id: "org" },
      refusal: () => null,
      member: id => ({ accountId: id, projectId: "project", trustedMachine: true, otherWorkspaces: true, capabilities: [...FULL, "edit", "terminal"] }),
      sharing: () => ({ owner, projectId: "project", visibility, sharedWith: [], creator: { accountId: owner, device: owner } }),
      launchFacts: () => ({ machine: "organization", person: { trusted: true, fullTerminal: false }, fullTerminalAccepted: false, isolatedTerminal: "none", owns: true, untrustedCanEdit: false }),
    } });
    const a = h.controllers.issue({ repositories: { web: [...FULL, "edit", "terminal"] } });
    owner = a.controllerId;
    const b = h.controllers.issue({ repositories: { web: [...FULL, "edit", "terminal"] } });
    const A = await admit(h, a.controllerId, a.secret);
    const B = await admit(h, b.controllerId, b.secret);
    await B.client.call("resume", {});
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.text(turn.turnId, "visible");
    const first = await B.client.waitFor<EventFrame>(frame => frame.type === "event");
    await B.client.close();
    h.port.text(turn.turnId, "buffered");
    visibility = "private";
    h.port.text(turn.turnId, "private");
    const again = await admit(h, b.controllerId, b.secret);
    const resume = { bootId: h.bootId, cursor: first.cursor };
    expect(await again.client.call("resume", resume)).toMatchObject({ ok: true, result: { replayed: 0 } });
    h.port.text(turn.turnId, "still private");
    await again.client.call("read", { request: { principal: again.principal, operation: "workspace.list" } });
    expect(again.client.events()).toEqual([]);
    await again.client.close();
    visibility = "project";
    const shared = await admit(h, b.controllerId, b.secret);
    expect(await shared.client.call("resume", resume)).toMatchObject({ ok: true, result: { replayed: 1 } });
    expect(shared.client.events()[0]?.event).toMatchObject({ text: "buffered" });
  });

  it("revalidates repository approval and the workspace binding at delivery and at replay", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.text(turn.turnId, "kept");
    const kept = await A.client.waitFor<EventFrame>(frame => frame.type === "event");
    await A.client.close();
    h.port.text(turn.turnId, "buffered");

    // Retired while disconnected: the buffered event is never replayed.
    h.port.retired.add("web");
    const again = await admit(h, a.controllerId, a.secret);
    expect(await again.client.call("resume", { bootId: h.bootId, cursor: { ...kept.cursor, sequence: kept.cursor.sequence - 1 } }))
      .toMatchObject({ ok: true, result: { replayed: 0 } });
    h.port.text(turn.turnId, "live while retired");
    await settle();
    expect(again.client.events()).toEqual([]);
    expect(await again.client.call("read", { request: { principal: again.principal, operation: "chats.list", destination: workspaceDestination(turn.workspaceId) } }))
      .toEqual({ ok: false, reason: "repository-unavailable" });
  });

  it("defers update while a turn or read is active and fences new work once idle", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const { client, principal } = await admit(h, a.controllerId, a.secret);
    const turn = await startTurn(client, principal, "web");
    const prepare = () => h.transport.prepareUpdate(() => h.adapter.idleForUpdate());
    expect(prepare()).toBe(false);
    h.port.finish(turn.turnId, "cancelled");
    const { entered, release } = h.port.holdGets();
    const read = client.call("read", { request: { principal, operation: "workspace.get", destination: workspaceDestination(turn.workspaceId) } });
    await entered;
    const ready = prepare();
    release();
    expect(ready).toBe(false);
    expect(await read).toMatchObject({ ok: true });
    expect(prepare()).toBe(true);
    expect(await client.call("operate", operation(principal, "AGENT_PROMPT", workspaceDestination(turn.workspaceId),
      { chatId: turn.chatId, prompt: "defer" }))).toMatchObject({ ok: false, reason: "not-available" });
    expect(h.port.starts).toBe(1);
  });

  it("keeps a revoked controller out after the clock goes back and the host restarts", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const clock = { now: 1_800_000_000_000 };
    const first = await host({ clock }, dir);
    const a = first.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(first, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    first.port.text(turn.turnId, "before revocation");
    const seen = await A.client.waitFor<EventFrame>(frame => frame.type === "event");
    clock.now += 60_000;
    first.controllers.revoke(a.controllerId);
    await A.client.done;

    // The clock is set back before the revocation; the same session can't resume or receive.
    clock.now -= 60 * 60_000;
    first.port.text(turn.turnId, "after the clock moved");
    expect(first.transport.connected(a.controllerId)).toBe(0);
    const before = await connect(first);
    before.send(helloFrame(a.controllerId, a.secret));
    await before.done;
    expect(before.bytes).toBe(0);
    await stop(first);

    const port = new ScriptedPort();
    port.workspaces = first.port.workspaces;
    port.chats = first.port.chats;
    const second = await host({ clock, port }, dir);
    expect(second.controllers.grant(a.controllerId)).toBeUndefined();
    expect(second.controllers.activeControllerIds()).toEqual([]);
    const retry = await connect(second);
    retry.send(helloFrame(a.controllerId, a.secret));
    await retry.done;
    expect(retry.bytes).toBe(0);
    // An answer or read in the old session's name is refused as revoked.
    expect(await second.adapter.read(A.principal, { principal: A.principal, operation: "workspace.list" }))
      .toEqual({ ok: false, reason: "revoked" });
    expect(await second.adapter.pendingRequests(A.principal)).toEqual({ ok: false, reason: "revoked" });
    expect(seen.cursor.controllerId).toBe(a.controllerId);
  });

  it("drops buffered events past the replay limit and asks for a snapshot instead of skipping them", async () => {
    const h = await host({ replayLimit: 2 });
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.text(turn.turnId, "1");
    const first = await A.client.waitFor<EventFrame>(frame => frame.type === "event");
    await A.client.close();
    for (const text of ["2", "3", "4"]) h.port.text(turn.turnId, text);
    const again = await admit(h, a.controllerId, a.secret);
    expect(await again.client.call("resume", { bootId: h.bootId, cursor: first.cursor })).toEqual({ ok: false, reason: "snapshot-required" });
    // Someone else's cursor is never accepted.
    const forged = { ...first.cursor, controllerId: uuid(99) };
    expect(await again.client.call("resume", { bootId: h.bootId, cursor: forged })).toEqual({ ok: false, reason: "wrong-controller" });
  });
});

describe("remote host transport: reconnect recovery", () => {
  const pendingOf = async (client: Client) => {
    const result = await client.call("pending", {});
    expect(result.ok).toBe(true);
    return (result.result as { requests: Permission[] }).requests;
  };

  it("never replays a prompt another session of the same controller answered", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const one = await admit(h, a.controllerId, a.secret);
    const two = await admit(h, a.controllerId, a.secret);
    for (const session of [one, two]) expect((await session.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(one.client, one.principal, "web");
    h.port.text(turn.turnId, "before");
    const before = await one.client.waitFor<EventFrame>(frame => frame.type === "event");
    h.port.permission(turn.turnId);
    const raised = (await permissionOf(one.client)).event as Permission;
    await permissionOf(two.client);
    expect(await pendingOf(two.client)).toEqual([raised]);
    await one.client.close();

    expect(await two.client.call("answer", answerRequest(two.principal, raised))).toEqual({ ok: true, result: { answered: true } });
    const again = await admit(h, a.controllerId, a.secret);
    expect(await again.client.call("resume", { bootId: h.bootId, cursor: before.cursor })).toMatchObject({ ok: true, result: { replayed: 0 } });
    expect(again.client.events()).toEqual([]);
    expect(await pendingOf(again.client)).toEqual([]);
  });

  it("never replays a prompt whose turn was cancelled or whose deadline passed", async () => {
    const clock = { now: 1_800_000_000_000 };
    const h = await host({ clock });
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const cancelled = await startTurn(A.client, A.principal, "web");
    const timed = await startTurn(A.client, A.principal, "web");
    h.port.text(cancelled.turnId, "start");
    const start = await A.client.waitFor<EventFrame>(frame => frame.type === "event");
    h.port.permission(cancelled.turnId);
    h.port.permission(timed.turnId, "Soon", clock.now + 60_000);
    await A.client.waitFor(() => A.client.events().filter(frame => frame.event.kind === "permission").length === 2);
    expect((await pendingOf(A.client)).map(prompt => prompt.turnId).sort()).toEqual([cancelled.turnId, timed.turnId].sort());

    // A second session of the same controller cancels one turn; the other's deadline passes.
    const B = await admit(h, a.controllerId, a.secret);
    expect((await B.client.call("operate", operation(B.principal, "AGENT_CANCEL", workspaceDestination(cancelled.workspaceId),
      { chatId: cancelled.chatId, turnId: cancelled.turnId }))).ok).toBe(true);
    await A.client.close();
    clock.now += 60_000;

    const again = await admit(h, a.controllerId, a.secret);
    expect((await again.client.call("resume", { bootId: h.bootId, cursor: start.cursor })).ok).toBe(true);
    expect(again.client.events().map(frame => frame.event.kind)).toEqual(["done"]);
    expect(await pendingOf(again.client)).toEqual([]);
  });

  it("verifies each repository once per replay pass and reads the clock afresh for every delivery", async () => {
    const clock = { now: 1_800_000_000_000 };
    const h = await host({ clock });
    const a = h.controllers.issue({ repositories: { web: FULL }, expiresAt: clock.now + 60 * 60_000 });
    const A = await admit(h, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.text(turn.turnId, "0");
    const first = await A.client.waitFor<EventFrame>(frame => frame.type === "event");
    await A.client.close();
    for (let i = 1; i <= 20; i += 1) h.port.text(turn.turnId, String(i));

    const again = await admit(h, a.controllerId, a.secret);
    let verifications = 0;
    const approved = h.port.repositoryApproved.bind(h.port);
    h.port.repositoryApproved = repositoryId => {
      verifications += 1;
      return approved(repositoryId);
    };
    // The grant expires partway through the pass: later entries are refused at their own delivery.
    let reads = 0;
    const tick = clock.now;
    const transport = h.transport as unknown as { now: () => number };
    transport.now = () => (++reads > 10 ? tick + 60 * 60_000 : tick);
    const resumed = await again.client.call("resume", { bootId: h.bootId, cursor: first.cursor });
    expect(resumed.ok).toBe(true);
    expect(verifications).toBe(1);
    const replayed = (resumed.result as { replayed: number }).replayed;
    expect(replayed).toBeGreaterThan(0);
    expect(replayed).toBeLessThan(20);
  });

  it("recovers an unanswered prompt evicted from the replay buffer, owner only, with its original deadline", async () => {
    const clock = { now: 1_800_000_000_000 };
    const h = await host({ clock, replayLimit: 2 });
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const other = h.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    const O = await admit(h, other.controllerId, other.secret);
    for (const session of [A, O]) expect((await session.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.text(turn.turnId, "first");
    const first = await A.client.waitFor<EventFrame>(frame => frame.type === "event");
    await A.client.close();
    h.port.permission(turn.turnId);
    for (const text of ["2", "3", "4"]) h.port.text(turn.turnId, text);
    clock.now += 5 * 60_000;

    const again = await admit(h, a.controllerId, a.secret);
    expect(await again.client.call("resume", { bootId: h.bootId, cursor: first.cursor })).toEqual({ ok: false, reason: "snapshot-required" });
    const [prompt, ...rest] = await pendingOf(again.client);
    expect(rest).toEqual([]);
    expect(prompt).toMatchObject({ kind: "permission", turnId: turn.turnId, workspaceId: turn.workspaceId, expiresAt: 1_800_000_000_000 + 30 * 60_000 });
    // Someone else with the same repository sees none of it.
    expect(await pendingOf(O.client)).toEqual([]);
    expect(await again.client.call("answer", answerRequest(again.principal, prompt))).toEqual({ ok: true, result: { answered: true } });
    expect(await pendingOf(again.client)).toEqual([]);
  });
});

describe("remote host transport: prompts and the clock", () => {
  const pendingOf = async (client: Client) => {
    const result = await client.call("pending", {});
    expect(result.ok).toBe(true);
    return (result.result as { requests: Permission[] }).requests;
  };
  const permissions = (client: Client) => client.events().filter(frame => frame.event.kind === "permission");

  /** A workspace and chat ready for a prompt, without starting a turn. */
  async function prepared(client: Client, principal: Parameters<typeof operation>[0]) {
    const created = await client.call("operate", operation(principal, "workspace.create", { kind: "repository", hostId: principal.hostId, repositoryId: "web" }, {}));
    const workspaceId = (created.result as { workspaceId: string }).workspaceId;
    const chatId = crypto.randomUUID();
    expect((await client.call("operate", operation(principal, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } }))).ok).toBe(true);
    return { workspaceId, chatId, prompt: operation(principal, "AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" }) };
  }

  /** A provider that raises a permission while its start is held, then starts or fails as the test says. */
  function holdStartAfterPrompt(h: Harness) {
    let settle!: (error?: Error) => void;
    const gate = new Promise<void>((resolve, reject) => { settle = error => (error ? reject(error) : resolve()); });
    const raised: Array<{ turnId: string; providerRequestId: string }> = [];
    h.port.startTurn = async input => {
      h.port.starts += 1;
      if (!input.authorize()) return false;
      h.port.turns.set(input.turnId, { chatId: input.chatId, running: true });
      raised.push({ turnId: input.turnId, providerRequestId: h.port.permission(input.turnId) });
      await gate;
      return true;
    };
    // The adapter's own ids, so the test can answer the exact request the provider raised.
    const ids: string[] = [];
    const adapter = h.adapter as unknown as { newId: () => string };
    const base = adapter.newId;
    adapter.newId = () => {
      const id = base();
      ids.push(id);
      return id;
    };
    return { raised, ids, start: () => settle(), fail: () => settle(new Error("provider exited")) };
  }

  const forged = (principal: Parameters<typeof answerRequest>[0], workspaceId: string, turnId: string, requestId: string) =>
    answerRequest(principal, { kind: "permission", workspaceId, chatId: "", turnId, requestId, resolverEpoch: 1, expiresAt: 0, title: "" });

  for (const outcome of ["fails", "succeeds"] as const) {
    it(`keeps a prompt raised while its turn is starting out of every session until the start succeeds (start ${outcome})`, async () => {
      const h = await host();
      const a = h.controllers.issue({ repositories: { web: FULL } });
      const one = await admit(h, a.controllerId, a.secret);
      const two = await admit(h, a.controllerId, a.secret);
      for (const session of [one, two]) expect((await session.client.call("resume", {})).ok).toBe(true);
      const ready = await prepared(one.client, one.principal);
      const start = holdStartAfterPrompt(h);
      const started = one.client.call("operate", ready.prompt);
      // A failed assertion must not leave the start held, or stopping the host waits on it.
      try {
        while (start.raised.length === 0) await settle(5);
        const [turnId, requestId] = start.ids;

        // While the start is held: no snapshot, no event and no answer, from any session of the owner.
        expect(await pendingOf(two.client)).toEqual([]);
        expect(await pendingOf(one.client)).toEqual([]);
        expect(await two.client.call("answer", forged(two.principal, ready.workspaceId, turnId!, requestId!)))
          .toEqual({ ok: false, reason: "wrong-request" });
        expect(h.port.answers).toEqual([]);
        expect([...permissions(one.client), ...permissions(two.client)]).toEqual([]);

        if (outcome === "fails") {
          start.fail();
          expect((await started).ok).toBe(false);
          await settle();
          expect(await pendingOf(two.client)).toEqual([]);
          expect(await two.client.call("answer", forged(two.principal, ready.workspaceId, turnId!, requestId!)))
            .toEqual({ ok: false, reason: "wrong-request" });
          expect([...permissions(one.client), ...permissions(two.client)]).toEqual([]);
          expect(h.port.answers).toEqual([]);
          return;
        }
        start.start();
        expect(await started).toMatchObject({ ok: true, result: { turnId } });
        const shown = (await permissionOf(two.client)).event as Permission;
        await permissionOf(one.client);
        await settle();
        // Exactly once, as the provider raised it.
        expect(shown).toMatchObject({ requestId, turnId, workspaceId: ready.workspaceId });
        expect(permissions(one.client)).toHaveLength(1);
        expect(permissions(two.client)).toHaveLength(1);
        expect(await pendingOf(two.client)).toEqual([shown]);
        expect(await two.client.call("answer", answerRequest(two.principal, shown))).toEqual({ ok: true, result: { answered: true } });
        expect(h.port.answers).toEqual([{ providerRequestId: start.raised[0]!.providerRequestId, response: { decision: "allow" } }]);
      } finally {
        start.fail();
      }
    });
  }

  it("leaves no prompt behind for a turn that ended while its start was held", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const ready = await prepared(A.client, A.principal);
    const start = holdStartAfterPrompt(h);
    const started = A.client.call("operate", ready.prompt);
    try {
      while (start.raised.length === 0) await settle(5);
      h.port.finish(start.raised[0]!.turnId);
      start.start();
      expect((await started).ok).toBe(true);
      await A.client.waitFor<EventFrame>(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done");
      expect(permissions(A.client)).toEqual([]);
      expect(await pendingOf(A.client)).toEqual([]);
    } finally {
      start.fail();
    }
  });

  /** Repository verification that takes long enough for the clock to pass `to`, from the call numbered `from` on (1-based). */
  function slowVerification(h: Harness, to: () => number) {
    const approved = h.port.repositoryApproved.bind(h.port);
    let armed = false, from = 1;
    const slow = {
      calls: 0,
      arm: (fromCall = 1) => { armed = true; from = fromCall; slow.calls = 0; },
      count: () => { armed = false; slow.calls = 0; },
    };
    h.port.repositoryApproved = repositoryId => {
      slow.calls += 1;
      if (armed && slow.calls >= from) h.clock.now = Math.max(h.clock.now, to());
      return approved(repositoryId);
    };
    return slow;
  }

  it("returns no read result whose grant expired during the last repository verification", async () => {
    const clock = { now: 1_800_000_000_000 };
    const h = await host({ clock });
    const expiresAt = clock.now + 60 * 60_000;
    const a = h.controllers.issue({ repositories: { web: FULL }, expiresAt });
    const A = await admit(h, a.controllerId, a.secret);
    const turn = await startTurn(A.client, A.principal, "web");
    const read = { request: { principal: A.principal, operation: "chats.list", destination: workspaceDestination(turn.workspaceId) } };
    const slow = slowVerification(h, () => expiresAt);
    slow.count();
    expect((await A.client.call("read", read)).ok).toBe(true);
    const verifications = slow.calls;
    expect(verifications).toBeGreaterThan(0);
    // The grant stands through every check but the last verification, after the engine answered.
    slow.arm(verifications);
    expect(await A.client.call("read", read)).toMatchObject({ ok: false });
  });

  it("replays no settled outcome whose grant expired while its repository was being verified, and runs nothing again", async () => {
    const clock = { now: 1_800_000_000_000 };
    const h = await host({ clock });
    const expiresAt = clock.now + 60 * 60_000;
    const a = h.controllers.issue({ repositories: { web: FULL }, expiresAt });
    const A = await admit(h, a.controllerId, a.secret);
    const turn = await startTurn(A.client, A.principal, "web");
    const starts = h.port.starts;
    expect(await A.client.call("operate", turn.prompt)).toEqual({ ok: true, result: { turnId: turn.turnId }, replayed: true });
    slowVerification(h, () => expiresAt).arm();
    expect(await A.client.call("operate", turn.prompt)).toMatchObject({ ok: false });
    expect(h.port.starts).toBe(starts);
  });

  it("refuses the whole workspace list when the grant expired while a later repository was being verified", async () => {
    const clock = { now: 1_800_000_000_000 };
    const h = await host({ clock });
    const expiresAt = clock.now + 60 * 60_000;
    const a = h.controllers.issue({ repositories: { web: FULL, api: FULL }, expiresAt });
    const A = await admit(h, a.controllerId, a.secret);
    await startTurn(A.client, A.principal, "web");
    await startTurn(A.client, A.principal, "api");
    const list = { request: { principal: A.principal, operation: "workspace.list" } };
    const slow = slowVerification(h, () => expiresAt);
    slow.count();
    const listed = await A.client.call("read", list);
    expect(listed).toMatchObject({ ok: true });
    expect((listed as { result: { workspaces: unknown[] } }).result.workspaces).toHaveLength(2);
    const verifications = slow.calls;
    expect(verifications).toBeGreaterThan(1);
    // Every check passes until the last delivery verification, for the second repository.
    slow.arm(verifications);
    expect(await A.client.call("read", list)).toMatchObject({ ok: false });
  });

  function expireOnFinalDeviceCheck(h: Harness, expiry: number) {
    const allowed = h.adapter.eventAllowed.bind(h.adapter);
    let checks = 0;
    h.adapter.eventAllowed = (...args) => {
      const result = allowed(...args);
      if (++checks === 2) h.clock.now = expiry;
      return result;
    };
  }

  it.each(["repository", "device"])("delivers no event whose grant expired while checking %s access", async step => {
    const clock = { now: 1_800_000_000_000 };
    const h = await host({ clock });
    const expiresAt = clock.now + 60 * 60_000;
    const a = h.controllers.issue({ repositories: { web: FULL }, expiresAt });
    const A = await admit(h, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.text(turn.turnId, "first");
    const first = await A.client.waitFor<EventFrame>(frame => frame.type === "event");
    await A.client.close();
    h.port.text(turn.turnId, "buffered");

    const again = await admit(h, a.controllerId, a.secret);
    if (step === "repository") slowVerification(h, () => expiresAt).arm();
    else expireOnFinalDeviceCheck(h, expiresAt);
    // The grant stood when the replay began; it expired during verification, so nothing is sent.
    await again.client.call("resume", { bootId: h.bootId, cursor: first.cursor }).catch(() => undefined);
    await settle();
    expect(again.client.events()).toEqual([]);
  });

  it.each(["repository", "device"])("replays no prompt whose deadline passed while checking %s access", async step => {
    const clock = { now: 1_800_000_000_000 };
    const h = await host({ clock });
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.text(turn.turnId, "first");
    const first = await A.client.waitFor<EventFrame>(frame => frame.type === "event");
    await A.client.close();
    const deadline = clock.now + 60_000;
    h.port.permission(turn.turnId, "Soon", deadline);

    const again = await admit(h, a.controllerId, a.secret);
    if (step === "repository") slowVerification(h, () => deadline).arm();
    else expireOnFinalDeviceCheck(h, deadline);
    // Live when the replay began; past its deadline once verified, so it is not sent.
    expect(await again.client.call("resume", { bootId: h.bootId, cursor: first.cursor })).toMatchObject({ ok: true, result: { replayed: 0 } });
    await settle();
    expect(again.client.events()).toEqual([]);
  });

  it("returns no prompt in a snapshot whose deadline passed while its repository was being verified", async () => {
    const clock = { now: 1_800_000_000_000 };
    const h = await host({ clock });
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    const deadline = clock.now + 60_000;
    h.port.permission(turn.turnId, "Soon", deadline);
    const raised = (await permissionOf(A.client)).event as Permission;
    expect(await pendingOf(A.client)).toEqual([raised]);
    slowVerification(h, () => deadline).arm();
    expect(await pendingOf(A.client)).toEqual([]);
  });

  it("tells a device that was away that a request ran out: nobody can answer it late, and the turn moved on once", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    await A.client.call("resume", {});
    const turn = await startTurn(A.client, A.principal, "web");
    h.port.permission(turn.turnId);
    const asked = (await A.client.waitFor<EventFrame>(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "permission")).event as Extract<EventFrame["event"], { kind: "permission" }>;
    await A.client.close();
    // Coming back in between doesn't make it wait longer.
    h.clock.now = asked.expiresAt - 1;
    const between = await admit(h, a.controllerId, a.secret);
    expect(await between.client.call("pending", {})).toMatchObject({ ok: true, result: { requests: [{ requestId: asked.requestId, expiresAt: asked.expiresAt }] } });
    await between.client.close();
    h.clock.now = asked.expiresAt;
    await h.adapter.expirePending();
    await h.adapter.expirePending();
    expect(h.port.answers).toEqual([]);
    expect(h.port.cancels).toEqual([turn.turnId]);

    const back = await admit(h, a.controllerId, a.secret);
    await back.client.call("read", { request: { principal: back.principal, operation: "session.capabilities", params: { announce: ["agent-sessions"] } } });
    expect(await back.client.call("answer", answerRequest(back.principal, asked))).toMatchObject({ ok: false, reason: "wrong-request" });
    expect(await back.client.call("pending", {})).toEqual({ ok: true, result: { requests: [] } });
    const window = await back.client.call("read", { request: { principal: back.principal, operation: "messages.window", destination: workspaceDestination(turn.workspaceId), params: { chatId: turn.chatId } } });
    const { entries } = window.result as { entries: Array<{ kind: string }> };
    expect(entries).toEqual([
      expect.objectContaining({ kind: "user" }),
      expect.objectContaining({ kind: "update", update: expect.objectContaining({ sessionUpdate: "tool_call", status: "completed", title: "Nobody answered in time, so the agent stopped" }) }),
      expect.objectContaining({ kind: "done", stopReason: "cancelled" }),
    ]);
    expect(h.port.answers).toEqual([]);
  });

  it("forwards no answer whose prompt expired while its repository was being verified", async () => {
    const clock = { now: 1_800_000_000_000 };
    const h = await host({ clock });
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const A = await admit(h, a.controllerId, a.secret);
    expect((await A.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(A.client, A.principal, "web");
    const deadline = clock.now + 60_000;
    h.port.permission(turn.turnId, "Soon", deadline);
    const raised = (await permissionOf(A.client)).event as Permission;
    slowVerification(h, () => deadline).arm();
    expect(await A.client.call("answer", answerRequest(A.principal, raised))).toMatchObject({ ok: false });
    expect(h.port.answers).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("remote host transport: socket directory", () => {
  it("listens in an owner-only directory with an owner-only socket and removes it on stop", async () => {
    const h = await host();
    const dir = path.dirname(h.socketPath);
    expect(dir).toBe(path.join(h.runtimeDir, "remote"));
    expect(fs.lstatSync(dir).mode & 0o777).toBe(0o700);
    const socket = fs.lstatSync(h.socketPath);
    expect(socket.isSocket()).toBe(true);
    expect(socket.mode & 0o777).toBe(0o600);
    await h.transport.stop();
    expect(fs.existsSync(h.socketPath)).toBe(false);
  });

  it("refuses a linked, shared or foreign directory and anything but a stale socket at the socket path", () => {
    const root = tempDir();
    dirs.push(root);
    const runtime = path.join(root, "runtime");
    fs.mkdirSync(runtime, { mode: 0o700 });

    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere, { mode: 0o700 });
    const linkedRuntime = path.join(root, "linked-runtime");
    fs.symlinkSync(runtime, linkedRuntime);
    expect(() => prepareControllerSocket(linkedRuntime)).toThrow(RemoteHostSocketError);

    fs.symlinkSync(elsewhere, path.join(runtime, "remote"));
    expect(() => prepareControllerSocket(runtime)).toThrow(/link/);
    fs.unlinkSync(path.join(runtime, "remote"));

    fs.mkdirSync(path.join(runtime, "remote"), { mode: 0o700 });
    fs.chmodSync(path.join(runtime, "remote"), 0o755);
    expect(() => prepareControllerSocket(runtime)).toThrow(/0700/);
    fs.chmodSync(path.join(runtime, "remote"), 0o700);

    fs.writeFileSync(path.join(runtime, "remote", "controller.sock"), "");
    expect(() => prepareControllerSocket(runtime)).toThrow(/Something other/);
    fs.unlinkSync(path.join(runtime, "remote", "controller.sock"));

    fs.chmodSync(runtime, 0o777);
    expect(() => prepareControllerSocket(runtime)).toThrow(/writable by other users/);
    fs.chmodSync(runtime, 0o700);

    if (process.getuid?.() === 0) {
      fs.chownSync(path.join(runtime, "remote"), 12345, 12345);
      expect(() => prepareControllerSocket(runtime)).toThrow(/another user/);
      fs.chownSync(path.join(runtime, "remote"), 0, 0);
    }
    expect(prepareControllerSocket(runtime).socketPath).toBe(path.join(runtime, "remote", "controller.sock"));
  });

  it("refuses a profile path too long for a Unix socket", () => {
    const root = tempDir();
    dirs.push(root);
    const runtime = path.join(root, "r".repeat(120));
    fs.mkdirSync(runtime, { mode: 0o700 });
    expect(() => prepareControllerSocket(runtime)).toThrow(/too long/);
  });
});

it("keeps Milestone A results, busy refusals, events and transcripts on a host with a queue", async () => {
  const h = await host({ sharedTurns: true });
  const a = h.controllers.issue({ repositories: { web: FULL } });
  const { client, principal } = await admit(h,a.controllerId,a.secret);
  await client.call("resume", {});
  const { chatId,workspaceId,turnId,prompt } = await startTurn(client,principal,"web");
  const dest = workspaceDestination(workspaceId);
  const retry = await client.call("operate",prompt);
  expect.soft(retry.result).toEqual({ turnId });
  expect.soft(await client.call("operate",operation(principal,"AGENT_PROMPT",dest,{chatId,prompt:"busy"})))
    .toMatchObject({ ok: false, reason: "failed" });
  h.port.finish(turnId);
  await settle();
  expect.soft(client.events().map(e => e.event.kind)).toEqual(["done"]);
  const window = await client.call("read",{ request:{principal,operation:"messages.window",destination:dest,params:{chatId}} });
  expect.soft(JSON.stringify(window)).not.toContain('"sender"');
  const again = await admit(h,a.controllerId,a.secret);
  const snapshot = await again.client.call("snapshot",{});
  expect(snapshot.ok).toBe(true);
  expect(JSON.stringify(snapshot)).not.toContain('"sender"');
});
