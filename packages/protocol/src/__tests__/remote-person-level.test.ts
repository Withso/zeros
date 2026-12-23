import { expect, it } from 'vitest';
import type { RemoteCapability } from '../remote-host';
import { remotePersonLevel } from '../remote-person-level';

const FILES: RemoteCapability[] = ['read', 'edit', 'commit-local'];
const level = (trusted: boolean, fullTerminal: boolean, ...projects: RemoteCapability[][]) => remotePersonLevel({ trusted, fullTerminal, projects: projects.map(capabilities => ({ capabilities })) });

it('names a level from the three fields the signed list has', () => {
  expect([level(true, true, FILES), level(true, false, FILES), level(false, false, FILES), level(false, false)].map(row => row.level)).toEqual(['full', 'trusted', 'limited', 'limited']);
  expect(level(false, false, [...FILES, 'terminal'])).toEqual({ level: 'isolated' });
  // A project they only read has nothing to run.
  expect(level(false, false, [...FILES, 'terminal'], ['read'])).toEqual({ level: 'isolated' });
  expect(level(false, false, [...FILES, 'terminal'], FILES)).toEqual({ level: 'isolated', partly: true });
  expect(level(false, false, ['read', 'terminal'], FILES)).toEqual({ level: 'limited' });
});
