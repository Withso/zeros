import { afterEach, expect, it, vi } from "vitest";
import { registerAttachmentSourceOwner, retainedAttachmentSourceIds } from "../attachment-source-retention";
import { discardAttachmentSources, prepareAttachmentSource, startAttachmentSourceMaintenance } from "../attachment-sources";
import type { ComposerAttachment } from "../composer-attachments";

afterEach(() => vi.unstubAllGlobals());
it("refuses to promise recoverable Create bytes when device storage is unavailable", async () => {
  vi.stubGlobal("indexedDB", undefined);
  const attachment: ComposerAttachment = {
    id: "new-file", name: "notes.txt", size: 5, mimeType: "text/plain", kind: "file",
    data: "", sourceFile: new Blob(["notes"]), sourcePortable: true, validation: { ok: true },
  };
  await expect(prepareAttachmentSource(attachment)).rejects.toThrow(/storage.*unavailable/i);
});

it("stops scheduled attachment maintenance when its document has been torn down", () => {
  const page = new EventTarget();
  const removeListener = vi.spyOn(page, "removeEventListener");
  const setTimeout = vi.fn<(callback: () => void, delay: number) => number>().mockReturnValue(1);
  const clearTimeout = vi.fn();
  const clearInterval = vi.fn();
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", { setTimeout, clearTimeout, setInterval: () => 2, clearInterval });
  const readDrafts = vi.fn(() => []);
  const stop = startAttachmentSourceMaintenance(readDrafts);
  try {
    retainedAttachmentSourceIds();
    expect(readDrafts).toHaveBeenCalledOnce();

    Reflect.deleteProperty(globalThis, "document");
    const sweep = setTimeout.mock.calls[0]![0];
    expect(sweep).not.toThrow();
    expect(clearTimeout).toHaveBeenCalledWith(1);
    expect(clearInterval).toHaveBeenCalledWith(2);
    expect(removeListener).toHaveBeenCalledWith("visibilitychange", sweep);
    retainedAttachmentSourceIds();
    expect(readDrafts).toHaveBeenCalledOnce();
  } finally {
    vi.stubGlobal("document", page);
    stop();
  }
});

/** One store of the browser database, with the calls that saved files need. */
function memoryDatabase(rows: Map<string, unknown>) {
  const store = {
    get: (key: string) => ({ result: rows.get(key) }),
    put: (value: unknown, key: string) => { rows.set(key, value); return { result: key }; },
    delete: (key: string) => { rows.delete(key); return { result: undefined }; },
  };
  return { open: () => {
    const open: Record<string, unknown> = { result: { close: () => {}, transaction: () => {
      const transaction: Record<string, unknown> = { objectStore: () => store };
      setTimeout(() => (transaction.oncomplete as () => void)());
      return transaction;
    } } };
    setTimeout(() => (open.onsuccess as () => void)());
    return open;
  } };
}

it("deletes the saved files of a deleted chat, except one that another draft still uses", async () => {
  const gone = "a".repeat(36), shared = "b".repeat(36), other = "c".repeat(36);
  const rows = new Map<string, unknown>([gone, shared, other].map(id => [id, new Blob([id])]));
  vi.stubGlobal("indexedDB", memoryDatabase(rows));
  const release = registerAttachmentSourceOwner(() => [{ sourceRecoveryId: shared }]);
  try {
    await discardAttachmentSources([gone, shared]);
    expect([...rows.keys()]).toEqual([shared, other]);
  } finally {
    release();
  }
});
