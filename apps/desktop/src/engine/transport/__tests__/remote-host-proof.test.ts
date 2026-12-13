import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteEventCursor } from "@zeros/protocol/remote-host";
import {
  admitted, Client, FULL, HOST, PROFILE, operation, repoDestination, settle, startHarness, startTurn, tempDir, workspaceDestination,
  type Frame, type Harness,
} from "./remote-host-fixtures";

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

async function host() {
  const root = tempDir();
  dirs.push(root);
  const h = await startHarness(root);
  harnesses.push(h);
  return h;
}

async function admit(h: Harness, controllerId: string, secret: string) {
  const session = await admitted(h, controllerId, secret);
  clients.push(session.client);
  return session;
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i += 1) await settle(5);
  expect(check()).toBe(true);
}

/** Makes the next workspace reads wait until released, so events can land while a snapshot is being prepared. */
function holdWorkspaceReads(h: Harness) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));
  const original = h.port.getWorkspace.bind(h.port);
  let entered = false;
  h.port.getWorkspace = async native => {
    entered = true;
    await gate;
    return original(native);
  };
  return { release, entered: () => entered };
}

type SnapshotResult = {
  ok: boolean; reason?: string;
  result?: {
    bootId: string; cursor: RemoteEventCursor;
    workspaces: Array<{ workspaceId: string; repository: { repositoryId: string }; chats: Array<{ chatId: string }> }>;
    requests: Array<{ requestId: string }>;
    transcripts: Array<{ chatId: string; entries: Array<{ kind: string; text?: string }> }>;
  };
};

const texts = (client: Client) => client.events().flatMap(frame => frame.event.kind === "text" ? [frame.event.text] : []);

describe("remote host transport: snapshot with a cursor boundary", () => {
  it("puts every concurrent event in the snapshot or after its cursor, never both or neither, and leaves out expired prompts", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const first = await admit(h, a.controllerId, a.secret);
    expect((await first.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(first.client, first.principal, "web");
    h.port.text(turn.turnId, "before");
    await first.client.close();

    const again = await admit(h, a.controllerId, a.secret);
    const held = holdWorkspaceReads(h);
    again.client.send({ type: "snapshot", id: "s1" });
    await until(held.entered);
    // While the host prepares the snapshot: a transcript entry, a prompt that
    // stays live, and one that expires before the snapshot is taken.
    h.port.text(turn.turnId, "during");
    h.port.permission(turn.turnId, "Edit README.md");
    h.port.permission(turn.turnId, "Short-lived", h.clock.now + 10);
    h.clock.now += 20;
    held.release();
    const frame = await again.client.waitFor(candidate => candidate.type === "result" && candidate.id === "s1");
    const snapshot = frame.result as SnapshotResult;
    expect(snapshot.ok).toBe(true);
    const state = snapshot.result!;
    expect(state.workspaces).toEqual([expect.objectContaining({
      workspaceId: turn.workspaceId, repository: { repositoryId: "web", name: "web" }, chats: [expect.objectContaining({ chatId: turn.chatId })],
    })]);
    expect(state.transcripts).toEqual([expect.objectContaining({ chatId: turn.chatId })]);
    expect(state.transcripts[0]!.entries.map(entry => entry.text)).toEqual(["fix it", "before", "during"]);
    expect(state.requests.map(request => (request as unknown as { title: string }).title)).toEqual(["Edit README.md"]);

    // Live from the cursor on: only what happened after it arrives, once.
    h.port.text(turn.turnId, "after");
    await again.client.waitFor(candidate => candidate.type === "event" && texts(again.client).includes("after"));
    await settle();
    expect(again.client.events().map(event => event.event.kind)).toEqual(["text"]);
    expect(again.client.events()[0]!.cursor.sequence).toBe(state.cursor.sequence + 1);
    // A second snapshot, or a resume, on a live session is refused.
    expect(await again.client.call("snapshot", {})).toEqual({ ok: false, reason: "invalid-request" });
    expect(await again.client.call("resume", {})).toEqual({ ok: false, reason: "invalid-request" });
  });

  it("never misses a chat created, and its turn completed, in a workspace already read while another is still loading", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const first = await admit(h, a.controllerId, a.secret);
    expect((await first.client.call("resume", {})).ok).toBe(true);
    const one = await startTurn(first.client, first.principal, "web");
    h.port.finish(one.turnId);
    const two = await startTurn(first.client, first.principal, "web");
    h.port.finish(two.turnId);
    // The workspace the snapshot reads second waits, once, until released.
    const [readFirst, readSecond] = h.bindings.list(HOST, PROFILE).map(binding => binding.workspaceId);
    const slow = h.bindings.get(readSecond!)!.nativeWorkspaceId;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let entered = false;
    const getWorkspace = h.port.getWorkspace.bind(h.port);
    h.port.getWorkspace = async native => {
      if (native === slow && !entered) {
        entered = true;
        await gate;
      }
      return getWorkspace(native);
    };

    const again = await admit(h, a.controllerId, a.secret);
    again.client.send({ type: "snapshot", id: "s1" });
    await until(() => entered);
    // In the workspace already read: a new chat, and a turn that runs to completion in it.
    const chatId = randomUUID();
    expect((await first.client.call("operate", operation(first.principal, "chats.upsert", workspaceDestination(readFirst!), { chat: { chatId } }))).ok).toBe(true);
    const started = await first.client.call("operate", operation(first.principal, "AGENT_PROMPT", workspaceDestination(readFirst!), { chatId, prompt: "new chat" }));
    expect(started.ok).toBe(true);
    const turnId = (started.result as { turnId: string }).turnId;
    h.port.text(turnId, "while loading");
    h.port.finish(turnId);
    release();

    const frame = await again.client.waitFor(candidate => candidate.type === "result" && candidate.id === "s1");
    const snapshot = frame.result as SnapshotResult;
    expect(snapshot.ok).toBe(true);
    const state = snapshot.result!;
    expect(state.workspaces.find(workspace => workspace.workspaceId === readFirst)!.chats.map(chat => chat.chatId)).toContain(chatId);
    const transcript = state.transcripts.find(entry => entry.chatId === chatId);
    expect(transcript?.entries.map(entry => entry.kind)).toEqual(["user", "text", "done"]);
    // Everything that turn reported is below the cursor: nothing of it arrives live.
    await settle();
    expect(again.client.events()).toEqual([]);
  });

  it("bounds the whole snapshot, workspace and chat lists included, and flags what it left out", async () => {
    const maxBytes = 6 * 1024;
    const h = await startHarness((() => { const dir = tempDir(); dirs.push(dir); return dir; })(),
      { snapshotLimits: { maxBytes, chatsPerWorkspace: 2, transcriptEntries: 50 } });
    harnesses.push(h);
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const first = await admit(h, a.controllerId, a.secret);
    expect((await first.client.call("resume", {})).ok).toBe(true);
    const turn = await startTurn(first.client, first.principal, "web");
    const busy = await first.client.call("operate", operation(first.principal, "workspace.create", repoDestination("web"), {}));
    const busyId = (busy.result as { workspaceId: string }).workspaceId;
    for (let i = 0; i < 3; i += 1)
      await first.client.call("operate", operation(first.principal, "chats.upsert", workspaceDestination(busyId), { chat: { chatId: randomUUID(), title: "t".repeat(100) } }));
    h.port.text(turn.turnId, "x".repeat(maxBytes));
    type Bounded = SnapshotResult & { result: { transcriptsTruncated: boolean; workspacesTruncated?: boolean } };
    const snapshotOf = async () => {
      const session = await admit(h, a.controllerId, a.secret);
      const before = session.client.bytes;
      const result = await session.client.call("snapshot", {}) as Bounded;
      expect(result.ok).toBe(true);
      expect(session.client.bytes - before).toBeLessThanOrEqual(maxBytes);
      return result.result;
    };

    const small = await snapshotOf();
    expect(small.workspacesTruncated).toBeUndefined();
    expect(small.transcriptsTruncated).toBe(true);
    expect(small.workspaces.find(workspace => workspace.workspaceId === turn.workspaceId)!.chats).toHaveLength(1);
    const listed = small.workspaces.find(workspace => workspace.workspaceId === busyId) as unknown as { chats: unknown[]; chatsTruncated?: boolean };
    expect(listed.chats).toHaveLength(2);
    expect(listed.chatsTruncated).toBe(true);

    // More workspaces than fit.
    for (let i = 0; i < 40; i += 1)
      expect((await first.client.call("operate", operation(first.principal, "workspace.create", repoDestination("web"), {}))).ok).toBe(true);
    const large = await snapshotOf();
    expect(large.workspacesTruncated).toBe(true);
    expect(large.workspaces.length).toBeLessThan(42);
  });

  it("keeps a session whose snapshot could not be encoded eligible for another snapshot", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const session = await admit(h, a.controllerId, a.secret);
    const prepare = h.adapter.prepareSnapshot.bind(h.adapter);
    h.adapter.prepareSnapshot = async () => {
      h.adapter.prepareSnapshot = prepare;
      return { ok: true, capture: () => ({ ok: true, result: { oversized: "x".repeat(17 * 1024 * 1024) } }) };
    };
    expect(await session.client.call("snapshot", {})).toEqual({ ok: false, reason: "failed" });
    // Not live: events wait below a cursor it never received, and a snapshot is still accepted.
    const retried = await session.client.call("snapshot", {}) as SnapshotResult;
    expect(retried.ok).toBe(true);
    expect(retried.result!.workspaces).toEqual([]);
  });

  it("gives nothing when the grant changes while the snapshot is prepared, and ends the session", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const first = await admit(h, a.controllerId, a.secret);
    await startTurn(first.client, first.principal, "web");
    await first.client.close();
    const again = await admit(h, a.controllerId, a.secret);
    const held = holdWorkspaceReads(h);
    again.client.send({ type: "snapshot", id: "s1" });
    await until(held.entered);
    h.controllers.regrant(a.controllerId, { repositories: { web: ["read"] } });
    held.release();
    await again.client.done;
    await settle();
    expect(again.client.frames.filter((frame: Frame) => frame.type === "result")).toEqual([]);
    expect(h.transport.outstandingRequests).toBe(0);
  });
});

describe("remote host transport: lost acknowledgements, by read-only status", () => {
  it("finds a workspace create whose result was lost: accepted while it runs, then settled, and a retry replays it", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const first = await admit(h, a.controllerId, a.secret);
    let release!: () => void;
    h.port.holdCreate = new Promise<void>(resolve => (release = resolve));
    const create = operation(first.principal, "workspace.create", repoDestination("web"), {});
    first.client.send({ type: "operate", id: "c1", ...create });
    await until(() => h.transport.outstandingRequests === 1);
    await first.client.close();

    const again = await admit(h, a.controllerId, a.secret);
    expect(await again.client.call("status", create)).toEqual({ ok: true, result: { state: "accepted" } });
    h.port.holdCreate = null;
    release();
    await until(() => h.transport.outstandingRequests === 0);
    const settled = await again.client.call("status", create);
    expect(settled).toEqual({ ok: true, result: { state: "succeeded", result: { workspaceId: expect.any(String) } } });
    expect(await again.client.call("operate", create)).toEqual({ ok: true, result: (settled.result as { result: unknown }).result, replayed: true });
    expect(h.port.workspaces.size).toBe(1);
    const unsent = operation(again.principal, "workspace.create", repoDestination("web"), {});
    expect(await again.client.call("status", unsent)).toEqual({
      ok: true, result: { state: "unconfirmed", operationId: (unsent.request as { operationId: string }).operationId },
    });
    expect(h.port.workspaces.size).toBe(1);
  });

  it("finds an agent start whose result was lost, and never starts the provider twice", async () => {
    const h = await host();
    const a = h.controllers.issue({ repositories: { web: FULL } });
    const first = await admit(h, a.controllerId, a.secret);
    const created = await first.client.call("operate", operation(first.principal, "workspace.create", repoDestination("web"), {}));
    const workspaceId = (created.result as { workspaceId: string }).workspaceId;
    const chatId = randomUUID();
    expect((await first.client.call("operate", operation(first.principal, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } }))).ok).toBe(true);
    let release!: () => void;
    h.port.holdStart = new Promise<void>(resolve => (release = resolve));
    const prompt = operation(first.principal, "AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" });
    first.client.send({ type: "operate", id: "p1", ...prompt });
    await until(() => h.port.starts === 1);
    await first.client.close();

    const again = await admit(h, a.controllerId, a.secret);
    expect(await again.client.call("status", prompt)).toEqual({ ok: true, result: { state: "accepted" } });
    h.port.holdStart = null;
    release();
    await until(() => h.transport.outstandingRequests === 0);
    const settled = await again.client.call("status", prompt);
    expect(settled).toEqual({ ok: true, result: { state: "succeeded", result: { turnId: expect.any(String) } } });
    expect(await again.client.call("operate", prompt)).toEqual({ ok: true, result: (settled.result as { result: unknown }).result, replayed: true });
    expect(h.port.starts).toBe(1);
  });
});
