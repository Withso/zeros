import { useCallback, useSyncExternalStore } from "react";
import type { createCloudWorkspaceDocument } from "../platform/cloud-workspaces";
import type { DispatcherBase } from "../shell/dispatcher/dispatcher-source";
import { createComposerDrafts } from "./create-composer-drafts";
import type { OwnSectionId } from "./sidebar-sections";

/** The branches Create shows for a draft. `owner` is the repository or project they were chosen in. */
export interface CloudCreateChoices {
  owner: string;
  source: DispatcherBase | null;
  /** "Merge into". */
  target: string | null;
  /** For the other repositories of a project of several. */
  bases: Readonly<Record<string, string>>;
}
export type CloudCreateBody = Omit<Parameters<typeof createCloudWorkspaceDocument>[0], "idempotencyKey">;

interface Request {
  fingerprint: string;
  idempotencyKey: string;
  body: CloudCreateBody;
  choices: CloudCreateChoices;
  section: OwnSectionId | null;
  pending: boolean;
  /** The Create page that sent it last. */
  page: object;
  /** The draft key its words are at: This Mac's side can hold them for a while. Null once they were cleared. */
  words: string | null;
}
/** By Create draft. Create closes for other pages while its request goes on, so the page can't own this. */
const requests = new Map<string, Request>();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };

// A move comes before the change of the key it leaves, so only words that were cleared end here.
createComposerDrafts.onMove((from, to) => {
  for (const request of requests.values()) if (request.words === from) request.words = to;
});
createComposerDrafts.subscribe(key => {
  if (createComposerDrafts.get(key)) return;
  for (const request of requests.values()) if (request.words === key) request.words = null;
});

export const cloudCreatePending = (draftKey: string | null) => draftKey !== null && requests.get(draftKey)?.pending === true;

/** The section an unanswered request was sent with, null for None. Undefined once it is answered. */
export function cloudCreateSection(draftKey: string | null): OwnSectionId | null | undefined {
  const request = draftKey === null ? undefined : requests.get(draftKey);
  return request?.pending ? request.section : undefined;
}

/** A later page doesn't inherit a request for other words: they are not a retry. */
function inherited(draftKey: string, page: object): Request | null {
  const request = requests.get(draftKey);
  if (!request || request.page === page || request.words === draftKey) return request ?? null;
  // Cleared words don't come back, so nothing will ask for this one again.
  if (!request.pending && request.words === null) requests.delete(draftKey);
  return null;
}

/** What to send, or null while this draft's request is unanswered. An unconfirmed one is sent again as it was, with
 * its key, so that a retry can't create a second workspace. */
export function beginCloudCreate(draftKey: string, body: CloudCreateBody, choices: CloudCreateChoices, page: object, section: OwnSectionId | null = null):
  { idempotencyKey: string; body: CloudCreateBody } | null {
  if (cloudCreatePending(draftKey)) return null;
  const last = inherited(draftKey, page);
  // Settings can be read after the first try. Its branch prefix is no choice made in Create.
  const fingerprint = JSON.stringify({ ...body, branchPrefix: undefined });
  const retry = last?.fingerprint === fingerprint ? last : null;
  const sent = { idempotencyKey: retry?.idempotencyKey ?? crypto.randomUUID(), body: retry?.body ?? body };
  requests.set(draftKey, { ...sent, fingerprint, choices, section, pending: true, page, words: draftKey });
  changed();
  return sent;
}

/** The branches to show again for a request that is unanswered or unconfirmed. */
export function cloudCreateChoices(draftKey: string, owner: string, page: object): CloudCreateChoices | null {
  const choices = inherited(draftKey, page)?.choices;
  return choices?.owner === owner ? choices : null;
}

/** What the page shows now. Another choice makes the next Create another request, also after one more visit. */
export function keepCloudCreateChoices(draftKey: string, choices: CloudCreateChoices): void {
  const request = requests.get(draftKey);
  if (request?.choices.owner === choices.owner) request.choices = choices;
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
