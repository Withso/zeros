import { z } from "zod";
import { cursorTeamIdSchema } from "@zeros/protocol/provider-auth";
import { providerAccountStoreKey } from "./provider-account-store";
import { readSecretValues, updateSecretValues } from "./secret-store";

// A companion entry, like the account revisions: the strict v1 account
// record stays readable by older builds.
const KEY = `${providerAccountStoreKey("cursor")}:teams`;
const MAX_ACCOUNTS = 20;
const teamsSchema = z.record(z.string().uuid(), cursorTeamIdSchema);

function decode(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try { return teamsSchema.parse(JSON.parse(raw)); } catch { return {}; }
}

/** The team a saved Cursor login chose; undefined keeps its ambient team. */
export function readCursorTeam(accountId: string | undefined): number | undefined {
  if (!accountId) return undefined;
  return decode(readSecretValues([KEY])[KEY] ?? null)[accountId];
}

export function writeCursorTeam(accountId: string, teamId: number | null, liveAccountIds: readonly string[]): void {
  updateSecretValues([KEY], (values) => {
    const live = new Set(liveAccountIds);
    const teams = Object.fromEntries(Object.entries(decode(values[KEY] ?? null)).filter(([id]) => live.has(id) && id !== accountId));
    if (teamId !== null) teams[accountId] = teamId;
    const entries = Object.entries(teams).slice(-MAX_ACCOUNTS);
    return { [KEY]: entries.length ? JSON.stringify(Object.fromEntries(entries)) : null };
  });
}
