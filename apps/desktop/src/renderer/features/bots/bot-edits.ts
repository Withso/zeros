// Edits in General the service hasn't confirmed yet, one record per Bot, held
// outside React: closing General, leaving the page or a failed save never
// drops what the owner typed. Each edit remembers the value it started from.
// When another device changed that same value, nothing is written until the
// owner chooses; when it changed something else, the save goes on.

import { useSyncExternalStore } from "react";

import type { BotProfile } from "../../platform/cloud-bots";
import { normalizeAvatar, type BotAvatarConfig } from "./avatar";
import { isRevisionConflict, outcomeUnknown } from "./bots-model";

/** Instructions are plain text here: none is "". */
export interface BotEditValues { name: string; instructions: string; avatar: BotAvatarConfig }
export type BotEditField = keyof BotEditValues;
interface Edit<T> {
  /** The confirmed value when the edit began. */
  base: T;
  mine: T;
  /** What was sent so far: finding one of these is this window's own save, not another device's. */
  sent?: T[];
}
type Fields = { [F in BotEditField]?: Edit<BotEditValues[F]> };
export interface BotEdits {
  fields: Fields;
  saving: boolean;
  problem: "failed" | "conflict" | null;
}
export type BotSave = "saved" | "failed" | "conflict";

export interface BotEditDeps {
  /** The last confirmed profile. */
  profile: () => BotProfile | undefined;
  read: () => Promise<BotProfile>;
  update: (patch: { expectedRevision: number; name?: string; instructions?: string | null; avatar?: BotAvatarConfig }) => Promise<BotProfile>;
  publish: (profile: BotProfile) => void;
}

export const BOT_EDIT_FIELDS: readonly BotEditField[] = ["name", "instructions", "avatar"];
const MAX_ROUNDS = 5;

const records = new Map<string, BotEdits>();
const running = new Map<string, Promise<BotSave>>();
/** Asked for again while a save was running. */
const again = new Set<string>();
const listeners = new Set<() => void>();

function set(key: string, value: BotEdits | null): void {
  if (value && Object.keys(value.fields).length) records.set(key, value);
  else records.delete(key);
  for (const listener of listeners) listener();
}

export const botEdits = (key: string): BotEdits | null => records.get(key) ?? null;

export function useBotEdits(key: string): BotEdits | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => botEdits(key),
    () => null,
  );
}

const confirmed = (profile: BotProfile): BotEditValues => ({
  name: profile.name, instructions: profile.instructions ?? "", avatar: normalizeAvatar(profile.avatar),
});

/** One comparable text per field, as the service would store it. */
function stored(field: BotEditField, value: BotEditValues[BotEditField]): string {
  if (field === "avatar") return JSON.stringify(normalizeAvatar(value));
  const text = value as string;
  return field === "name" ? text.trim() : text.trim() ? text : "";
}
const same = (field: BotEditField, a: BotEditValues[BotEditField], b: BotEditValues[BotEditField]) => stored(field, a) === stored(field, b);

/** A blank name can't be saved; its field says so. */
const savable = (fields: Fields) => BOT_EDIT_FIELDS.filter((field) => fields[field] && (field !== "name" || !!fields.name!.mine.trim()));

export const hasUnsavedEdits = (key: string): boolean => savable(records.get(key)?.fields ?? {}).length > 0;

/** The owner changed one field. The first change remembers what it started from. */
export function editBot<F extends BotEditField>(key: string, field: F, from: BotEditValues[F], mine: BotEditValues[F]): void {
  const record = records.get(key) ?? { fields: {}, saving: false, problem: null };
  const known = record.fields[field] as Edit<BotEditValues[F]> | undefined;
  const base = known?.base ?? from;
  const fields: Fields = { ...record.fields };
  // Back to where it began is no edit, unless the earlier text is already on its way.
  const undone = field === "avatar" ? same(field, base, mine) : base === mine;
  if (undone && !record.saving && known?.sent === undefined) delete fields[field];
  else (fields as Record<string, unknown>)[field] = { ...known, base, mine };
  set(key, { ...record, fields, problem: Object.keys(fields).length ? record.problem : null });
}

export function dropBotEdit(key: string, field?: BotEditField): void {
  const record = records.get(key);
  if (!record) return;
  const fields = { ...record.fields };
  if (field) delete fields[field];
  set(key, field ? { ...record, fields } : null);
}

/** The fields another device changed while the owner was changing them too. */
export function conflictingFields(edits: BotEdits, profile: BotProfile): BotEditField[] {
  const latest = confirmed(profile);
  return savable(edits.fields).filter((field) => {
    const { base, mine, sent } = edits.fields[field]!;
    return [base, mine, ...(sent ?? [])].every((value) => !same(field, value, latest[field]));
  });
}

/** Save mine: the owner has seen the latest and writes over it. */
export function keepMine(key: string, seen: BotProfile): void {
  const record = records.get(key);
  if (!record) return;
  const fields: Fields = { ...record.fields };
  const latest = confirmed(seen);
  for (const field of conflictingFields(record, seen)) {
    (fields as Record<string, unknown>)[field] = { base: latest[field], mine: fields[field]!.mine };
  }
  set(key, { ...record, fields, problem: null });
}

/** Use latest: the other device's values stay. Edits to other fields are kept. */
export function takeLatest(key: string, seen: BotProfile): void {
  const record = records.get(key);
  if (!record) return;
  const fields = { ...record.fields };
  for (const field of conflictingFields(record, seen)) delete fields[field];
  set(key, { ...record, fields, problem: null });
}

/** Save everything the owner changed on this Bot. One save at a time; asking
 * again meanwhile also saves what was typed since. */
export function saveBotEdits(key: string, deps: BotEditDeps): Promise<BotSave> {
  const current = running.get(key);
  if (current) {
    again.add(key);
    return current;
  }
  const run = save(key, deps).finally(() => { running.delete(key); again.delete(key); });
  running.set(key, run);
  return run;
}

async function save(key: string, deps: BotEditDeps): Promise<BotSave> {
  const stop = (problem: "failed" | "conflict"): BotSave => {
    const record = records.get(key);
    // Deleted or access lost meanwhile: there is nothing left to save.
    if (!record) return "saved";
    set(key, { ...record, saving: false, problem });
    return problem;
  };
  for (let round = 0; round < MAX_ROUNDS; round++) {
    again.delete(key);
    const record = records.get(key);
    if (!record) return "saved";
    const profile = deps.profile();
    // An archived Bot takes no edits: they wait for Restore, or until the owner discards them.
    if (!profile || profile.lifecycle === "archived") return stop("failed");
    const latest = confirmed(profile);
    const fields: Fields = { ...record.fields };
    for (const field of savable(fields)) if (same(field, fields[field]!.mine, latest[field])) delete fields[field];
    const pending = savable(fields);
    if (!pending.length) {
      set(key, { fields, saving: false, problem: null });
      return "saved";
    }
    if (conflictingFields({ ...record, fields }, profile).length) {
      set(key, { ...record, fields });
      return stop("conflict");
    }
    const sent = Object.fromEntries(pending.map((field) => [field, fields[field]!.mine])) as Partial<BotEditValues>;
    for (const field of pending) (fields as Record<string, unknown>)[field] = { ...fields[field], sent: [...(fields[field]!.sent ?? []), sent[field]] };
    set(key, { ...record, fields, saving: true });
    try {
      const saved = await deps.update({
        expectedRevision: profile.revision,
        ...(sent.name !== undefined ? { name: sent.name.trim() } : {}),
        ...(sent.instructions !== undefined ? { instructions: sent.instructions.trim() ? sent.instructions : null } : {}),
        ...(sent.avatar !== undefined ? { avatar: sent.avatar } : {}),
      });
      if (!records.has(key)) return "saved";
      deps.publish(saved);
      settle(key, sent, saved);
      if (!again.has(key) || !hasUnsavedEdits(key)) {
        set(key, { fields: records.get(key)?.fields ?? {}, saving: false, problem: null });
        return "saved";
      }
    } catch (error) {
      if (!records.has(key)) return "saved";
      if (!isRevisionConflict(error) && !outcomeUnknown(error)) return stop("failed");
      // Another device was first, or the answer was lost: look before writing again.
      const fresh = await deps.read().catch(() => null);
      if (!records.has(key)) return "saved";
      if (fresh) deps.publish(fresh);
      // Nothing changed this Bot since: the save was refused or never arrived.
      if (!fresh || fresh.revision === profile.revision) return stop("failed");
      settle(key, sent, fresh);
    }
  }
  return stop("failed");
}

/** What was sent is now confirmed: it's no longer an edit, and text typed since starts from it. */
function settle(key: string, sent: Partial<BotEditValues>, profile: BotProfile): void {
  const record = records.get(key);
  if (!record) return;
  const latest = confirmed(profile);
  const fields: Fields = { ...record.fields };
  for (const field of BOT_EDIT_FIELDS) {
    const edit = fields[field];
    if (!edit || sent[field] === undefined || !same(field, sent[field]!, latest[field])) continue;
    if (same(field, edit.mine, latest[field])) delete fields[field];
    else (fields as Record<string, unknown>)[field] = { base: latest[field], mine: edit.mine };
  }
  set(key, { ...record, fields });
}

/** Bots deleted elsewhere, or a scope the owner can no longer see. */
export function forgetBotEdits(prefix: string, keep?: ReadonlySet<string>): void {
  for (const key of [...records.keys()]) if (key.startsWith(prefix) && !keep?.has(key)) set(key, null);
}
