import type { FileLinkEnd } from "./file-links";

/** Files a person asked to link. Published here, so a file's menu need not import the dialog. */
export interface LinkFilesRequest { source: FileLinkEnd; path: string; folder: boolean }
let request: LinkFilesRequest | null = null;
const listeners = new Set<() => void>();
const set = (next: LinkFilesRequest | null) => { request = next; for (const listener of listeners) listener(); };

export const openLinkFiles = (next: LinkFilesRequest) => set(next);
export const closeLinkFiles = () => { if (request) set(null); };
export const readLinkFiles = () => request;
export const subscribeLinkFiles = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
