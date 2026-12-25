import { describe, expect, it } from 'vitest';
import {
  REMOTE_AUTHORITY_REFUSALS, RemoteAccessFrameSchema, RemoteChatQueueSchema, RemoteMessageEventSchema, RemotePromptResultSchema, RemotePromptStatusSchema,
  RemoteQueueEventSchema, RemoteSteerResultSchema,
  RemoteShareCandidatesSchema, RemoteWorkspaceAccessParamsSchema, RemoteWorkspaceAccessSchema, RemoteWorkspaceReassignParamsSchema, RemoteWorkspaceShareParamsSchema,
} from '../remote-authority';
import { acceptedSessionCapabilities, REMOTE_SESSION_CAPABILITIES_AT_ONCE, REMOTE_SESSION_CAPABILITY_ROUNDS, RemoteSessionCapabilitySchema } from '../remote-agents';
import { REMOTE_OPERATION_REVISIONS } from '../remote-operation-catalog';
import { remoteOperationCapability, remoteOperationDestination } from '../remote-host';

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const ok = (schema: { safeParse(value: unknown): { success: boolean } }, value: unknown) => schema.safeParse(value).success;
const sender = { accountId: uuid(1), controllerId: uuid(2), operationId: uuid(3), name: 'Priya' };

describe('people on a host', () => {
  it('asks for the least capability its new operations need, on a workspace', () => {
    for (const operation of ['workspace.access', 'workspace.share', 'workspace.reassign']) {
      expect(remoteOperationCapability(operation)).toBe('read');
      expect(remoteOperationDestination(operation)).toBe('workspace');
    }
    for (const operation of ['AGENT_UNQUEUE', 'AGENT_RESUME_QUEUE']) expect(remoteOperationCapability(operation)).toBe('run-agent');
  });

  it('is spoken only where both sides know it', () => {
    expect(RemoteSessionCapabilitySchema.options.length).toBeLessThanOrEqual(REMOTE_SESSION_CAPABILITIES_AT_ONCE * REMOTE_SESSION_CAPABILITY_ROUNDS);
    expect(acceptedSessionCapabilities(['agent-sessions', 'authority'], ['agent-sessions'])).toEqual(['agent-sessions']);
    expect(acceptedSessionCapabilities(['authority'], ['agent-sessions', 'authority'])).toEqual(['authority']);
  });

  it('shares with named people only when shared, and reassigns to someone else', () => {
    const share = (visibility: string, accounts: string[]) => ok(RemoteWorkspaceShareParamsSchema, { visibility, accounts, expectedRevision: 1 });
    expect([share('shared', [uuid(1)]), share('private', []), share('project', [])]).toEqual([true, true, true]);
    expect([share('shared', []), share('private', [uuid(1)]), share('shared', [uuid(1), uuid(1)]), share('everyone', [])]).toEqual([false, false, false, false]);
    const reassign = (toAccountId: string) => ok(RemoteWorkspaceReassignParamsSchema, { toAccountId, expectedOwnerAccountId: uuid(1), expectedOwnerRevision: 1 });
    expect([reassign(uuid(2)), reassign(uuid(1))]).toEqual([true, false]);
  });

  it('names who a workspace could be shared with by name alone, and only when asked', () => {
    const candidates = { project: 'Zeros', people: [{ accountId: uuid(1), name: 'Priya' }], cut: false };
    expect(ok(RemoteShareCandidatesSchema, candidates)).toBe(true);
    for (const extra of [{ email: 'p@example.invalid' }, { role: 'admin' }, { trusted: true }])
      expect(ok(RemoteShareCandidatesSchema, { ...candidates, people: [{ ...candidates.people[0], ...extra }] })).toBe(false);
    expect(ok(RemoteShareCandidatesSchema, { ...candidates, people: Array.from({ length: 201 }, (_, n) => ({ accountId: uuid(n), name: null })) })).toBe(false);
    expect([{}, { candidates: true }, { candidates: false }, { people: true }].map(value => ok(RemoteWorkspaceAccessParamsSchema, value))).toEqual([true, true, false, false]);
    expect(REMOTE_OPERATION_REVISIONS['workspace.access']).toBe(2);
  });

  it('says what became of a message, and never a turn it did not have', () => {
    expect(ok(RemotePromptResultSchema, { state: 'queued', ahead: 0 })).toBe(true);
    expect(ok(RemotePromptResultSchema, { turnId: uuid(1) })).toBe(false);
    for (const state of ['steered', 'interrupted', 'turn-ended']) expect(ok(RemoteSteerResultSchema, { state })).toBe(true);
    expect(ok(RemotePromptStatusSchema, { state: 'running', turnId: uuid(1) })).toBe(true);
    for (const value of [{ state: 'running', turnId: null }, { state: 'dropped', turnId: uuid(1) }, { state: 'queued' }]) expect(ok(RemotePromptStatusSchema, value)).toBe(false);
    const message = { kind: 'message', workspaceId: uuid(4), chatId: uuid(5), operationId: uuid(3), turnId: null, sender, text: 'hello', state: 'queued' };
    expect(ok(RemoteMessageEventSchema, message)).toBe(true);
    expect(ok(RemoteMessageEventSchema, { ...message, sender: { ...sender, accountId: null, name: null } })).toBe(true);
    expect(ok(RemoteMessageEventSchema, { ...message, sender: { ...sender, email: 'p@example.invalid' } })).toBe(false);
  });

  it('shows a paused queue to an app that was not there, and why it waits', () => {
    const queue = { chatId: uuid(5), paused: { reason: 'stopped', by: { accountId: uuid(1), controllerId: uuid(2), name: null } }, waiting: [{ sender, text: 'hello', cut: false }] };
    expect(ok(RemoteChatQueueSchema, queue)).toBe(true);
    expect(ok(RemoteChatQueueSchema, { ...queue, paused: { reason: 'away' }, waiting: [] })).toBe(true);
    expect(ok(RemoteChatQueueSchema, { ...queue, paused: { reason: 'away', by: queue.paused.by } })).toBe(false);
    expect(ok(RemoteChatQueueSchema, { ...queue, waiting: [{ sender, text: 'x'.repeat(2049), cut: true }] })).toBe(false);
    expect(ok(RemoteQueueEventSchema, { kind: 'queue', workspaceId: uuid(4), chatId: uuid(5), paused: null })).toBe(true);
    expect(remoteOperationCapability('chats.queue')).toBe('read');
  });

  it('describes a personal machine, and people whose name it never knew', () => {
    const person = { accountId: uuid(1), name: null };
    const sharing = { projectId: null, creator: person, owner: person, ownerRevision: 1, visibility: 'private', sharedWith: [], revision: 1 };
    const may = { capabilities: ['read'], share: true, agents: true, terminal: 'full', untrackedFiles: true };
    expect(ok(RemoteWorkspaceAccessSchema, { workspaceId: uuid(4), accessRevision: 'a1', github: 'withso/zeros', sharing, may })).toBe(true);
  });

  it('describes a host nobody enrolled without inventing people', () => {
    const may = { capabilities: ['read'], share: false, agents: false, terminal: 'none', untrackedFiles: false };
    expect(ok(RemoteWorkspaceAccessSchema, { workspaceId: uuid(4), accessRevision: 'a1', github: null, sharing: null, may })).toBe(true);
    const frame = { type: 'access', account: null, machine: null, expiresInMs: null, changed: [], removed: [] };
    expect(ok(RemoteAccessFrameSchema, frame)).toBe(true);
    expect(ok(RemoteAccessFrameSchema, { ...frame, changed: [{ workspaceId: uuid(4), accessRevision: 'has space' }] })).toBe(false);
  });

  it('explains each refusal in one line without naming anything', () => {
    for (const text of Object.values(REMOTE_AUTHORITY_REFUSALS)) expect(text).toMatch(/^[A-Z][^{}$\n]{10,200}\.$/);
  });
});
