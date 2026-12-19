import { getSetting, setSetting } from "../../platform/settings";

/** Zeros servers removed from this device whose removal Zeros keeps for Undo,
 * so a chat that later calls one can offer Add back (D39). A server an admin
 * removed elsewhere is not here, so a member sees no Add back for it. */
export interface RemovedCloudMcp { organizationId: string; key: string; id: string; name: string; removedAt: number }

const SETTING = "mcp-removed-cloud-servers";
const MAX = 64;
/** The control plane keeps a removed server this long (D50). */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

function read(now: number): RemovedCloudMcp[] {
  const raw = getSetting<unknown>(SETTING, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is RemovedCloudMcp => !!entry && typeof entry === "object" &&
    ["organizationId", "key", "id", "name"].every((field) => typeof (entry as Record<string, unknown>)[field] === "string") &&
    typeof (entry as Record<string, unknown>).removedAt === "number" && now - (entry as RemovedCloudMcp).removedAt <= KEEP_MS);
}

export function rememberRemovedCloudMcp(entry: Omit<RemovedCloudMcp, "removedAt">, now = Date.now()): void {
  setSetting(SETTING, [...read(now).filter((saved) => saved.id !== entry.id), { ...entry, removedAt: now }].slice(-MAX));
}

export function forgetRemovedCloudMcp(id: string, now = Date.now()): void {
  setSetting(SETTING, read(now).filter((saved) => saved.id !== id));
}

/** The latest removed server in the organization that `matches`: by its
 * name as the chat's tools spell it, or by its id. */
export function removedCloudMcpNamed(organizationId: string, matches: (saved: Pick<RemovedCloudMcp, "id" | "name">) => boolean, now = Date.now()): RemovedCloudMcp | null {
  return read(now).filter((saved) => saved.organizationId === organizationId && matches(saved)).at(-1) ?? null;
}
