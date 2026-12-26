import { useCallback, useSyncExternalStore } from "react";
import { createComposerDrafts } from "./create-composer-drafts";

interface Request {
  fingerprint: string;
  idempotencyKey: string;
  pending: boolean;
  /** The Create page that sent it last. */
  page: object;
  /** Its words were cleared or replaced since. */
  otherDraft: boolean;
}
/** By Create draft. Create closes for other pages while its request goes on, so the page can't own this. */
const requests = new Map<string, Request>();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };

createComposerDrafts.subscribe(key => {
  const request = requests.get(key);
  if (request && !createComposerDrafts.get(key)) request.otherDraft = true;
});

export const cloudCreatePending = (draftKey: string | null) => draftKey !== null && requests.get(draftKey)?.pending === true;

/** The idempotency key to send, or null while this draft's request is unanswered. An unconfirmed one keeps its key,
 * so that a retry can't create a second workspace. A later page doesn't inherit it for other words: they are not a retry. */
export function beginCloudCreate(draftKey: string, fingerprint: string, page: object): string | null {
  const last = requests.get(draftKey);
  if (last?.pending) return null;
  const retry = last?.fingerprint === fingerprint && (last.page === page || !last.otherDraft);
  const idempotencyKey = retry ? last.idempotencyKey : crypto.randomUUID();
  requests.set(draftKey, { fingerprint, idempotencyKey, pending: true, page, otherDraft: false });
  changed();
  return idempotencyKey;
}

/** `settled`: created, or refused before anything was. */
export function endCloudCreate(draftKey: string, idempotencyKey: string, settled: boolean): void {
  const request = requests.get(draftKey);
  if (request?.idempotencyKey !== idempotencyKey) return;
  if (settled) requests.delete(draftKey);
  else request.pending = false;
  changed();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export function useCloudCreatePending(draftKey: string | null): boolean {
  return useSyncExternalStore(subscribe, useCallback(() => cloudCreatePending(draftKey), [draftKey]));
}
