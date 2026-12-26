import { z } from "zod";
import { RemoteAgentChoiceSchema } from "@zeros/protocol/remote-agents";
import { parseRemoteScopedId, parseRemoteWorkspaceKey, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { savedAccountPresentationOwner } from "../platform/account-presentation-cache";

/** A chat that its computer doesn't have yet, with what was picked for it. */
const NewChat = z.object({ id: z.string(), agentId: z.string().nullable(), picks: RemoteAgentChoiceSchema.partial() });
export type RemoteNewPlace = z.infer<typeof NewChat>;

/** What the window had open on other computers, so that a restart shows it again. Ids only: a name never stands here,
 * and nothing of it is authority. It belongs to one account and goes with it. */
export interface RemotePlace { folder: string; chats: readonly string[]; started: readonly RemoteNewPlace[] }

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
    return places.slice(-PLACES).flatMap((place: { folder?: unknown; chats?: unknown; started?: unknown } | null) => {
      const folder = remotePlaceOf(place?.folder);
      if (!folder || folder !== place?.folder) return [];
      const here = (id: unknown): id is string => id !== folder && remotePlaceOf(id) === folder;
      return [{
        folder, chats: (Array.isArray(place.chats) ? place.chats : []).filter(here).slice(-CHATS),
        started: (Array.isArray(place.started) ? place.started : []).flatMap(chat => { const { data } = NewChat.safeParse(chat); return data && here(data.id) ? [data] : []; }).slice(-CHATS),
      }];
    });
  } catch { return []; }
}

export function saveRemotePlaces(places: readonly RemotePlace[]): void {
  const owner = savedAccountPresentationOwner();
  const next = owner && places.length ? JSON.stringify({ owner, places: places.slice(-PLACES).map(({ folder, chats, started }) =>
    ({ folder, chats: chats.slice(-CHATS), ...(started.length && { started: started.slice(-CHATS) }) })) }) : null;
  if (next === saved) return;
  try {
    if (next) localStorage.setItem(KEY, next);
    else localStorage.removeItem(KEY);
    saved = next;
  } catch { /* A restart then opens without them. */ }
}
