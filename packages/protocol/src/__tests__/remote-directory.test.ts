import { describe, expect, it } from 'vitest';
import { REMOTE_DIRECTORY_MAX_BYTES, RemoteDirectoryReplySchema, RemoteDirectoryRequestSchema, RemoteDirectorySchema, type RemoteDirectory } from '../remote-directory';

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const key = (letter: string) => letter.repeat(43);
const directory = (): RemoteDirectory => ({
  format: 1, audience: { hostId: uuid(1), profileId: uuid(2), hostKey: key('A') }, revision: 5, nonce: key('n'), issuedAt: 1, maxAgeMs: 86_400_000,
  machine: { machineId: uuid(3), kind: 'organization', ownerId: uuid(4), trustedPeople: true, offlineHistory: 'prohibited' },
  projects: [{ projectId: uuid(5), name: 'Web' }],
  members: [{
    accountId: uuid(6), name: 'Priya', role: 'member', trusted: false, fullTerminal: false,
    git: { githubUserId: '12', name: 'Priya', email: '12+priya@users.noreply.github.com' }, devices: [key('B')],
    projects: [{ projectId: uuid(5), revision: 1, capabilities: ['read', 'edit'], otherWorkspaces: true, workspaceLimit: 4 }],
  }],
});
const accepts = (change: (value: RemoteDirectory) => void) => {
  const value = directory();
  change(value);
  return RemoteDirectorySchema.safeParse(value).success;
};

describe('a directory', () => {
  it('describes an organization machine, one with trusted people, and a personal one', () => {
    expect(accepts(() => {})).toBe(true);
    expect(accepts(value => { Object.assign(value.members[0]!, { trusted: true, fullTerminal: true, git: null }); })).toBe(true);
    expect(accepts(value => { value.machine.kind = 'personal'; value.machine.ownerId = uuid(6); value.maxAgeMs = null; value.projects = []; value.members[0]!.projects = []; })).toBe(true);
  });

  it('says in format 2 whether it updates by itself and whose agents may control, each in its one place', () => {
    expect(accepts(value => { value.format = 2; })).toBe(true);
    expect(accepts(value => { value.format = 2; value.machine.automaticUpdates = false; value.members[0]!.projects[0]!.agentsMayControl = true; })).toBe(true);
    const personal = (value: RemoteDirectory) => {
      Object.assign(value, { format: 2, maxAgeMs: null, projects: [] });
      Object.assign(value.machine, { kind: 'personal', ownerId: uuid(6), automaticUpdates: false });
      Object.assign(value.members[0]!, { projects: [], agentsMayControl: true });
    };
    expect(accepts(personal)).toBe(true);
    expect(accepts(value => { personal(value); value.members[0]!.projects = directory().members[0]!.projects; })).toBe(false);
  });

  it('says in format 3 whether agents from elsewhere may hand work to it, on an organization machine only', () => {
    for (const allowed of [false, true]) expect(accepts(value => { value.format = 3; value.machine.agentsFromElsewhere = allowed; })).toBe(true);
    expect(accepts(value => {
      Object.assign(value, { format: 3, maxAgeMs: null, projects: [] }); Object.assign(value.machine, { kind: 'personal', ownerId: uuid(6), agentsFromElsewhere: false }); value.members[0]!.projects = [];
    })).toBe(false);
  });

  it('fits two hundred people in twenty projects each', () => {
    const value = directory();
    value.projects = Array.from({ length: 200 }, (_, n) => ({ projectId: uuid(1000 + n), name: `Project ${n}` }));
    value.members = Array.from({ length: 200 }, (_, n) => ({
      ...value.members[0]!, accountId: uuid(5000 + n), devices: [0, 1, 2].map(d => `${n}-${d}`.padEnd(43, 'A')),
      projects: Array.from({ length: 20 }, (_, p) => ({ projectId: uuid(1000 + ((n + p) % 200)), revision: 1, capabilities: ['read', 'edit', 'commit-local', 'create-workspace', 'terminal', 'run-agent', 'push-publish'], otherWorkspaces: true, workspaceLimit: 10 })),
    })) as RemoteDirectory['members'];
    expect(RemoteDirectorySchema.safeParse(value).error?.issues ?? []).toEqual([]);
    expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThan(REMOTE_DIRECTORY_MAX_BYTES);
  });

  it.each<[string, (value: RemoteDirectory) => void]>([
    ['a person listed twice', value => { value.members.push({ ...value.members[0]!, devices: [] }); }],
    ['one device of two people', value => { value.members.push({ ...value.members[0]!, accountId: uuid(7) }); }],
    ['a project it does not list', value => { value.members[0]!.projects[0]!.projectId = uuid(9); }],
    ['a project listed twice', value => { value.projects.push({ ...value.projects[0]! }); }],
    ['one person twice in a project', value => { value.members[0]!.projects.push({ ...value.members[0]!.projects[0]! }); }],
    ['agents without Read', value => { value.members[0]!.projects[0]!.capabilities = ['run-agent']; }],
    ['an organization machine that never expires', value => { value.maxAgeMs = null; }],
    ['an age past the longest allowed', value => { value.maxAgeMs = 8 * 86_400_000; }],
    ['a personal machine with someone else', value => { value.machine.kind = 'personal'; }],
    ['a personal machine with projects', value => { value.machine.kind = 'personal'; value.machine.ownerId = uuid(6); value.maxAgeMs = null; }],
    ['trust where the machine allows none', value => { value.machine.trustedPeople = false; value.members[0]!.trusted = true; }],
    ['a full terminal without trust', value => { value.members[0]!.fullTerminal = true; }],
    ['a name that hides its direction', value => { value.members[0]!.name = 'Priya\u202e'; }],
    ['a field this format does not have', value => { Object.assign(value, { note: 'restriction' }); }],
    ['a newer format', value => { Object.assign(value, { format: 4 }); }],
    ['agents from elsewhere in format 2', value => { value.format = 2; value.machine.agentsFromElsewhere = false; }],
    ['updates by itself in format 1', value => { value.machine.automaticUpdates = false; }],
    ['agents that may control in format 1', value => { value.members[0]!.projects[0]!.agentsMayControl = false; }],
    ['a field format 2 does not have', value => { Object.assign(value, { format: 2, note: 'restriction' }); }],
    ['an organization machine that allows a person\'s agents everywhere', value => { value.format = 2; value.members[0]!.agentsMayControl = true; }],
  ])('refuses %s', (_, change) => {
    expect(accepts(change)).toBe(false);
  });

  it('is asked for with the formats and key the host has', () => {
    const request = { hostId: uuid(1), profileId: uuid(2), nonce: key('n'), at: 1, formats: { oldest: 1, newest: 1 }, keySequence: 1, after: null };
    expect(RemoteDirectoryRequestSchema.safeParse(request).success).toBe(true);
    expect(RemoteDirectoryRequestSchema.safeParse({ ...request, formats: { oldest: 2, newest: 1 } }).success).toBe(false);
    expect(RemoteDirectoryReplySchema.safeParse({ state: 'directory', directory: { payload: '{}', keyId: 'k'.repeat(16), signature: 's'.repeat(86) }, keys: [] }).success).toBe(true);
    expect(RemoteDirectoryReplySchema.safeParse({ state: 'unchanged' }).success).toBe(true);
  });
});
