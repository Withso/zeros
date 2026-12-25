import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { HostPromptQueue, type HostPrompt, type HostPromptStore, type QueueState, type PromptStatus } from "../prompt-queue";

class Store implements HostPromptStore {
  chats = new Map<string, QueueState>();
  outcomes = new Map<string, PromptStatus>();
  load() { return structuredClone([...this.chats.values()]); }
  status(id: string) { return this.outcomes.get(id); }
  save(key: string, state: QueueState | null, changes: PromptStatus[], record?: () => void) {
    record?.();
    if (state) this.chats.set(key, structuredClone(state));
    else this.chats.delete(key);
    for (const change of changes) this.outcomes.set(change.sender.operationId, change);
  }
}

const sender = (accountId: string | null = "a", controllerId = "device") => ({ accountId, controllerId, operationId: randomUUID() });
const prompt = (text: string, from = sender()): HostPrompt => ({
  chatId: "chat", workspaceId: "workspace", prompt: text, sender: from, grantEpoch: 1,
  target: { kind: "workspace", repositoryId: "repo", nativeWorkspaceId: "native", bindingGeneration: 1 },
  choice: { modeId: null, modelId: null },
});

function boot(store = new Store(), allowed = (_message: HostPrompt) => true, denied = (_message: HostPrompt) => {}) {
  const starts: string[] = [];
  const interrupted = vi.fn();
  const queue = new HostPromptQueue(store, {
    allowed, denied, interrupted, publish: vi.fn(), newId: randomUUID,
    start: async (item, dispatch) => { if (!dispatch()) return false; starts.push(item.prompt); return true; },
  });
  queue.recover();
  return { store, queue, starts, interrupted };
}

describe("host prompt queue", () => {
  it.each([true, false])("keeps a Stop pause across restart, enrolled=%s", enrolled => {
    const { queue, store } = boot();
    const owner = sender(enrolled ? "a" : null);
    const first = prompt("first", owner);
    const next = prompt("next", sender(enrolled ? "b" : null, "other"));
    queue.send(first);
    queue.send(next);
    queue.pause(first, owner);
    queue.finish(first);
    const again = boot(store);
    expect(again.starts).toEqual([]);
    const takeover = prompt("takeover", sender(owner.accountId, enrolled ? "another" : owner.controllerId));
    again.queue.send(takeover);
    expect(again.starts).toEqual(["takeover"]);
    again.queue.finish(takeover);
    expect(again.starts).toEqual(["takeover", "next"]);
  });

  it("holds the next owner send when the Mac stops a remotely started turn, even across restart", () => {
    const { queue, store, starts } = boot();
    const first = prompt("running"), waiting = prompt("waiting");
    queue.send(first);
    queue.send(waiting);
    queue.ownerAction(first.chatId, "stop", sender("a", "mac"));
    queue.finish(first);
    expect(starts).toEqual(["running"]);
    const again = boot(store);
    expect(again.starts).toEqual([]);
    expect(again.queue.view(waiting).paused).toMatchObject({ reason: "stopped" });
    again.queue.ownerAction(first.chatId, "send", sender("a", "mac"));
    expect(again.queue.view(waiting).paused).toBeNull();
    again.queue.recheck();
    expect(again.starts).toEqual(["waiting"]);
  });

  it("resumes in order on another sender's send or an explicit resume", () => {
    for (const resume of [true, false]) {
      const { queue, starts } = boot();
      const first = prompt("first"), next = prompt("next");
      queue.send(first);
      queue.send(next);
      queue.pause(first, first.sender);
      queue.finish(first);
      expect(starts).toEqual(["first"]);
      if (resume) queue.resume(first);
      else queue.send(prompt("later", sender("b", "other")));
      queue.finish(next);
      expect(starts).toEqual(resume ? ["first", "next"] : ["first", "next", "later"]);
    }
  });

  it("interrupts an active turn once, rechecks the backlog and preserves status by original id", () => {
    const { queue, store } = boot();
    const first = prompt("first"), revoked = prompt("lost"), next = prompt("next");
    queue.send(first);
    queue.send(revoked);
    queue.send(next);
    expect(store.status(next.sender.operationId)?.state).toBe("queued");
    const again = boot(store, message => message.prompt !== "lost");
    expect(again.interrupted).toHaveBeenCalledTimes(1);
    expect(again.starts).toEqual(["next"]);
    expect(store.status(revoked.sender.operationId)?.state).toBe("dropped");
    expect(store.status(next.sender.operationId)?.state).toBe("running");
    again.queue.finish(next);
    expect(boot(store).starts).toEqual([]);
  });

  it("tells of what may not start any more together with its drop, and not of what somebody took out", () => {
    const store = new Store(), told: string[] = [], state = (message: HostPrompt) => store.status(message.sender.operationId)?.state;
    let may = true;
    const { queue } = boot(store, message => may || message.prompt !== "lost", message => { told.push(`${message.prompt} ${state(message)}`); });
    const [first, lost, taken] = [prompt("first"), prompt("lost"), prompt("taken")];
    for (const message of [first, lost, taken]) queue.send(message);
    queue.withdraw(id => id === taken.sender.operationId);
    may = false;
    queue.recheck();
    may = true;
    queue.finish(first);
    expect([told, state(lost), state(taken)]).toEqual([["lost queued"], "dropped", "dropped"]);
  });

  it("lets a sender's second device or the owner remove one waiting operation, exactly once", () => {
    for (const owner of [false, true]) {
      const { queue, store, starts } = boot();
      const first = prompt("first"), next = prompt("next");
      queue.send(first);
      queue.send(next);
      const id = next.sender.operationId;
      expect(queue.remove(first, id, sender("other"), false)).toBe("denied");
      const actor = sender(owner ? "owner" : "a", "another");
      expect(queue.remove(first, id, actor, owner)).toBe(true);
      expect(queue.remove(first, id, actor, owner)).toBe(false);
      queue.finish(first);
      expect(store.status(id)?.state).toBe("dropped");
      expect(starts).toEqual(["first"]);
    }
  });

  it("drops revoked work on restart even while a queue is paused", () => {
    const { queue, store } = boot();
    const first = prompt("first"), next = prompt("next");
    queue.send(first);
    queue.send(next);
    queue.pause(first, first.sender);
    queue.finish(first);
    const again = boot(store, () => false);
    expect(store.status(next.sender.operationId)?.state).toBe("dropped");
    expect(again.starts).toEqual([]);
  });

  it("uses the freed running slot when another sender releases a full paused queue", () => {
    const { queue, starts } = boot();
    const first = prompt("first");
    queue.send(first);
    for (let i = 0; i < 32; i++) queue.send(prompt(String(i)));
    queue.pause(first, first.sender);
    queue.finish(first);
    expect(queue.send(prompt("last", sender("b", "other")))).toEqual({ state: "queued", ahead: 31 });
    expect(starts).toEqual(["first", "0"]);
  });

  it("keeps an accepted turn runnable when its live announcement fails", () => {
    const store = new Store();
    const start = vi.fn(async (_: unknown, dispatch: () => boolean) => dispatch());
    const queue = new HostPromptQueue(store, {
      allowed: () => true, start, newId: randomUUID, interrupted: vi.fn(),
      publish: () => { throw new Error("transport disconnected"); },
    });
    const message = prompt("first");
    expect(queue.send(message)).toMatchObject({ state: "started" });
    expect(start).toHaveBeenCalledOnce();
    expect(store.status(message.sender.operationId)?.state).toBe("running");
  });

  it("does not revive a revoked prompt if the drop write failed and permission returned", () => {
    let allowed = true;
    const { queue, store, starts } = boot(new Store(), () => allowed);
    const first = prompt("first"), next = prompt("next");
    queue.send(first);
    queue.send(next);
    allowed = false;
    vi.spyOn(store, "save").mockImplementationOnce(() => { throw new Error("full"); });
    queue.recheck();
    allowed = true;
    queue.finish(first);
    expect(starts).toEqual(["first"]);
    expect(store.status(next.sender.operationId)?.state).toBe("dropped");
  });

  it("never launches an unsaved message or removes one that already started", () => {
    const { store, starts, queue } = boot();
    vi.spyOn(store, "save").mockImplementationOnce(() => { throw new Error("write failed"); });
    const first = prompt("first");
    expect(() => queue.send(first)).toThrow("write failed");
    expect(starts).toEqual([]);
    queue.send(first);
    expect(queue.remove(first, first.sender.operationId, first.sender, false)).toBe(false);
    expect(starts).toEqual(["first"]);
  });
});

it("loads all chats before recovering either and retries each independently after disk full", () => {
  const { queue, store } = boot();
  for (const chatId of ["first","second"]) for (const text of ["started","one","two"])
    queue.send({ ...prompt(text), chatId });
  const save = store.save.bind(store);
  const fail = vi.spyOn(store,"save").mockImplementation(() => { throw new Error("full"); });
  const recovered = boot(store);
  fail.mockImplementation(save);
  const next = { ...prompt("three"), chatId: "second" };
  recovered.queue.send(next);
  recovered.queue.recheck();
  expect(recovered.starts).toEqual(["one","one"]);
  expect(recovered.queue.view(next).waiting.map(row => row.text)).toEqual(["two","three"]);
});
