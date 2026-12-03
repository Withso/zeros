import { afterEach, expect, it, vi } from "vitest";
import { retainedAttachmentSourceIds } from "../attachment-source-retention";
import { prepareAttachmentSource, startAttachmentSourceMaintenance } from "../attachment-sources";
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
