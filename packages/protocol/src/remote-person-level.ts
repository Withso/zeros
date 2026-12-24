import type { RemoteCapability } from './remote-host';

/** What an administrator chose for a person on an organization's computer. For the app and the host: the server names no level. */
export type RemotePersonLevel = 'limited' | 'isolated' | 'trusted' | 'full';
type PersonTerms = { trusted: boolean; fullTerminal: boolean; projects: readonly { capabilities: readonly RemoteCapability[] }[] };

/**
 * The one place that names a person's level. Someone isolated isn't trusted and has Terminal, for a space that sees only
 * their own workspace: the signed list says it with fields every host reads, and one that holds no space refuses it.
 * `partly`: they have it in some of the projects they may change, which only a command can make. A host decides per project.
 */
export function remotePersonLevel({ trusted, fullTerminal, projects }: PersonTerms): { level: RemotePersonLevel; partly?: true } {
  if (trusted) return { level: fullTerminal ? 'full' : 'trusted' };
  const editable = projects.filter(({ capabilities }) => capabilities.includes('read') && capabilities.includes('edit'));
  const isolated = editable.filter(({ capabilities }) => capabilities.includes('terminal')).length;
  return isolated === 0 ? { level: 'limited' } : { level: 'isolated', ...(isolated < editable.length && { partly: true }) };
}
