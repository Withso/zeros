import { vi } from "vitest";
import { blobBase64 } from "../../../shared/lib/blob-base64";

/** This device's store for the bytes of picked files, as far as attachment-sources.ts uses it. It outlives the window, as the real one does. */
export function storeBytes(rows = new Map<string, unknown>()) {
  const store = {
    get: (key: string) => ({ result: rows.get(key) }),
    put: (value: unknown, key: string) => { rows.set(key, value); return { result: key }; },
    delete: (key: string) => { rows.delete(key); return { result: undefined }; },
  };
  const transaction = () => {
    const at: { objectStore(): typeof store; oncomplete?(): void } = { objectStore: () => store };
    queueMicrotask(() => at.oncomplete?.());
    return at;
  };
  vi.stubGlobal("indexedDB", { open: () => {
    const request: { result: object; onsuccess?(): void } = { result: { close() {}, transaction } };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  } });
  // jsdom reads a file only this way.
  Object.assign(Blob.prototype, { arrayBuffer(this: Blob) { return blobBase64(this).then(base64 => Uint8Array.from(Buffer.from(base64, "base64")).buffer); } });
  return rows;
}
