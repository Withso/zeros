// Delivered files the service refused for lack of access, per Bot, held
// outside React: the card stays while the conversation is read again and
// while another Bot is open.

import { useSyncExternalStore } from "react";

const NONE: ReadonlySet<string> = new Set();
const refused = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();

function set(key: string, files: ReadonlySet<string>): void {
  if (files.size) refused.set(key, files);
  else refused.delete(key);
  for (const listener of listeners) listener();
}

export const refusedFiles = (key: string): ReadonlySet<string> => refused.get(key) ?? NONE;

export function useRefusedFiles(key: string): ReadonlySet<string> {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => refusedFiles(key),
    () => NONE,
  );
}

export function refuseFile(key: string, file: string): void {
  if (!refusedFiles(key).has(file)) set(key, new Set(refusedFiles(key)).add(file));
}

/** It can be opened again. */
export function allowFile(key: string, file: string): void {
  if (refusedFiles(key).has(file)) set(key, new Set([...refusedFiles(key)].filter((entry) => entry !== file)));
}

/** Bots deleted elsewhere, or a scope the owner can no longer see. */
export function forgetRefusedFiles(prefix: string, keep?: ReadonlySet<string>): void {
  for (const key of [...refused.keys()]) if (key.startsWith(prefix) && !keep?.has(key)) set(key, NONE);
}
