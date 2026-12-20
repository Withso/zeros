import { describe, expect, it, vi } from "vitest";

import type { BotQueueItem } from "../../../platform/cloud-bots";
import { ControlPlaneError } from "../../team/control-plane";
import { mergeDrafts, QueueEdit, type QueueEditDeps } from "../bot-queue-edit";

const item = (patch: Partial<BotQueueItem> = {}): BotQueueItem => ({ id: "q1", text: "Check refunds", revision: 3, editing: false, ...patch });

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function deps(queue: () => readonly BotQueueItem[], update: QueueEditDeps["update"] = vi.fn(async () => {})) {
  return { update: vi.fn(update), reload: vi.fn(async () => queue()) };
}

describe("QueueEdit", () => {
  it("holds the message, then saves against the revision the service confirms", async () => {
    const d = deps(() => [item({ revision: 4, editing: true })]);
    const editor = new QueueEdit(d, item());
    expect(d.update).toHaveBeenCalledWith("q1", { expectedRevision: 3, editing: true });
    await expect(editor.finish("  Check refunds and retries ")).resolves.toEqual({ kind: "done" });
    expect(d.update).toHaveBeenLastCalledWith("q1", { expectedRevision: 4, editing: false, text: "Check refunds and retries" });
  });

  it("waits for the hold to settle before saving, so a fast Enter cannot race it", async () => {
    const hold = deferred();
    const order: string[] = [];
    const d = deps(() => [item({ revision: 4, editing: true })], async (_id, patch) => {
      order.push(patch.editing ? "hold" : "save");
      if (patch.editing) await hold.promise;
    });
    const editor = new QueueEdit(d, item());
    const saving = editor.finish("New text");
    await Promise.resolve();
    expect(d.reload).not.toHaveBeenCalled();
    hold.resolve();
    await expect(saving).resolves.toEqual({ kind: "done" });
    expect(order).toEqual(["hold", "save"]);
  });

  it("releases an unchanged message on cancel, and writes nothing when no hold remains", async () => {
    const held = deps(() => [item({ revision: 4, editing: true })]);
    await new QueueEdit(held, item()).finish(null);
    expect(held.update).toHaveBeenLastCalledWith("q1", { expectedRevision: 4, editing: false });

    const free = deps(() => [item({ revision: 5, editing: false })], async (_id, patch) => {
      if (patch.editing) throw new ControlPlaneError(409, "bot_revision_conflict", "");
    });
    await expect(new QueueEdit(free, item()).finish(null)).resolves.toEqual({ kind: "done" });
    expect(free.update).toHaveBeenCalledTimes(1);
  });

  it("returns the typed text when the message was sent before the edit landed", async () => {
    const d = deps(() => []);
    await expect(new QueueEdit(d, item()).finish("Edited")).resolves.toEqual({ kind: "gone", text: "Edited" });
    await expect(new QueueEdit(deps(() => []), item()).finish("Check refunds")).resolves.toEqual({ kind: "gone", text: null });
  });

  it("keeps the edit open with its text when the save fails, and can try again on fresh state", async () => {
    let revision = 4;
    const d = deps(() => [item({ revision, editing: true })], vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ControlPlaneError(409, "bot_revision_conflict", "changed"))
      .mockResolvedValueOnce(undefined));
    const editor = new QueueEdit(d, item());
    const failed = await editor.finish("Edited");
    expect(failed).toMatchObject({ kind: "failed", text: "Edited" });
    revision = 6;
    await expect(editor.finish("Edited")).resolves.toEqual({ kind: "done" });
    expect(d.update).toHaveBeenLastCalledWith("q1", { expectedRevision: 6, editing: false, text: "Edited" });
  });

  it("keeps the typed text when the queue cannot be read", async () => {
    const d = { update: vi.fn(async () => {}), reload: vi.fn(async () => { throw new TypeError("offline"); }) };
    await expect(new QueueEdit(d, item()).finish("Edited")).resolves.toMatchObject({ kind: "failed", text: "Edited" });
  });

  it("does not place a second hold on a message already held", () => {
    const d = deps(() => []);
    void new QueueEdit(d, item({ editing: true }));
    expect(d.update).not.toHaveBeenCalled();
  });
});

describe("mergeDrafts", () => {
  it("keeps both the earlier draft and an edit that could not be saved", () => {
    expect(mergeDrafts("", null)).toBe("");
    expect(mergeDrafts("Draft", null)).toBe("Draft");
    expect(mergeDrafts("  ", "Edit")).toBe("Edit");
    expect(mergeDrafts("Draft", "Edit")).toBe("Draft\n\nEdit");
  });
});
