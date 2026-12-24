import { parseRemoteScopedId, parseRemoteWorkspaceKey, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { savedAccountPresentationOwner } from "../platform/account-presentation-cache";

/** What the window had open on other computers, so that a restart shows it again. Ids only: a name never stands here,
 * and nothing of it is authority. It belongs to one account and goes with it. */
export interface RemotePlace { folder: string; chats: readonly string[] }

const KEY = "zeros:remote-places:v1";
const PLACES = 16, CHATS = 64;
let saved: string | null | undefined;

function parsed<T>(read: () => T | null): T | null {
  try { return read(); } catch { return null; }
}
/** The workspace that a folder or a chat id on another computer names. */
export function remotePlaceOf(value: unknown): string | null {
  const target = parsed(() => parseRemoteWorkspaceKey(value)) ?? parsed(() => parseRemoteScopedId(value));
  return target && remoteWorkspaceKey(target);
}

export function loadRemotePlaces(): RemotePlace[] {
  try {
    const { owner, places } = JSON.parse(localStorage.getItem(KEY) ?? "{}") as { owner?: unknown; places?: unknown };
    if (!owner || owner !== savedAccountPresentationOwner() || !Array.isArray(places)) return [];
    return places.slice(-PLACES).flatMap((place: { folder?: unknown; chats?: unknown } | null) => {
      const folder = remotePlaceOf(place?.folder);
      if (!folder || folder !== place?.folder) return [];
      return [{ folder, chats: (Array.isArray(place.chats) ? place.chats : []).filter((id): id is string => id !== folder && remotePlaceOf(id) === folder).slice(-CHATS) }];
    });
  } catch { return []; }
}

export function saveRemotePlaces(places: readonly RemotePlace[]): void {
  const owner = savedAccountPresentationOwner();
  const next = owner && places.length ? JSON.stringify({ owner, places: places.slice(-PLACES).map(({ folder, chats }) => ({ folder, chats: chats.slice(-CHATS) })) }) : null;
  if (next === saved) return;
  try {
    if (next) localStorage.setItem(KEY, next);
    else localStorage.removeItem(KEY);
    saved = next;
  } catch { /* A restart then opens without them. */ }
}
