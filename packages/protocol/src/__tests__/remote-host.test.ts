import { describe, expect, it } from 'vitest';
import {
  acceptRemoteOperation, authorizeRemote, authorizeRemoteAnswer, authorizeRemoteResume, canonicalRemoteOperationInput,
  isRemoteDestinationValue, negotiateRemoteVersion, parseRemoteScopedId, parseRemoteWorkspaceKey, reconcileRemoteOperation,
  REMOTE_PROTOCOL, RemoteEventCursorSchema, RemoteGrantSchema, RemoteHelloSchema, RemoteOperationReceiptSchema,
  RemoteOperationRequestSchema, RemoteWorkspaceBindingSchema, remoteEventVisible, remoteScopedId, remoteTargetForValue,
  remoteWorkspaceKey,
  type RemoteGrant, type RemoteOperationLedger, type RemoteOperationReceipt, type RemoteOperationRequest,
  type RemotePendingAnswer, type RemotePrincipal,
} from '../remote-host';

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const HOST_A = uuid(1), HOST_B = uuid(2), PROFILE = uuid(3), ME = uuid(4), OTHER = uuid(5), WS = uuid(6);
const NOW = 1_800_000_000_000;
const digest = (c: string) => c.repeat(64);

const grant = (change: Partial<RemoteGrant> = {}): RemoteGrant => RemoteGrantSchema.parse({
  hostId: HOST_A, profileId: PROFILE, controllerId: ME, epoch: 2, issuedAt: NOW - 1000,
  repositories: { web: ['read', 'edit', 'create-workspace', 'run-agent'], api: ['read'] },
  ...change,
});
const me: RemotePrincipal = { hostId: HOST_A, profileId: PROFILE, controllerId: ME, grantEpoch: 2 };

describe('remote workspace identity', () => {
  it('round-trips keys and scoped ids for one host and workspace', () => {
    const key = remoteWorkspaceKey({ hostId: HOST_A, workspaceId: WS });
    expect(parseRemoteWorkspaceKey(`${key}/src/app.ts`)).toEqual({ hostId: HOST_A, workspaceId: WS, relativePath: 'src/app.ts' });
    expect(parseRemoteWorkspaceKey(key)).toEqual({ hostId: HOST_A, workspaceId: WS, relativePath: '' });
    const id = remoteScopedId({ hostId: HOST_A, workspaceId: WS }, 'chat/1');
    expect(parseRemoteScopedId(id)).toEqual({ hostId: HOST_A, workspaceId: WS, id: 'chat/1' });
    expect(remoteTargetForValue(id)).toEqual({ hostId: HOST_A, workspaceId: WS });
  });

  it('keeps identical workspace ids on two hosts apart', () => {
    expect(remoteWorkspaceKey({ hostId: HOST_A, workspaceId: WS })).not.toBe(remoteWorkspaceKey({ hostId: HOST_B, workspaceId: WS }));
  });

  it.each([
    'remote://nope', `remote://${HOST_A}`, `remote:${HOST_A}:bad:x`, 'REMOTE:',
    `remote://${HOST_A}/${WS}/../etc`, `remote://${HOST_A}/${WS}//etc`, `remote://${HOST_A}/${WS}/src//app.ts`,
    `remote://${HOST_A}/${WS}/src/`, `remote://${HOST_A}/${WS}/./src`, `remote://${HOST_A}/${WS}/a\\b`,
  ])('refuses malformed remote value %s instead of falling through', value => {
    expect(isRemoteDestinationValue(value)).toBe(true);
    expect(() => remoteTargetForValue(value)).toThrow();
  });

  it('leaves Local paths and Cloud keys to their own owners', () => {
    for (const value of ['/Users/me/web', 'chat-1', `cloud://${uuid(7)}/${WS}`, undefined, 42]) {
      expect(isRemoteDestinationValue(value)).toBe(false);
      expect(remoteTargetForValue(value)).toBeNull();
    }
  });

  it('binds the host-issued workspace UUID to a native engine id without sharing keys', () => {
    const native = 'ws_8f3a2c-add-canvas-zoom';
    const onA = RemoteWorkspaceBindingSchema.parse({ workspaceId: uuid(30), hostId: HOST_A, profileId: PROFILE, nativeWorkspaceId: native });
    const onB = RemoteWorkspaceBindingSchema.parse({ workspaceId: uuid(31), hostId: HOST_B, profileId: uuid(8), nativeWorkspaceId: native });
    expect(remoteWorkspaceKey(onA)).not.toBe(remoteWorkspaceKey(onB));
    expect(RemoteWorkspaceBindingSchema.safeParse({ ...onA, nativeWorkspaceId: 'ws_0a1b2c-fix-login-redirect' }).success).toBe(true);
    for (const bad of ['/Users/me/web', 'ws_xyz-a', native.replace('ws_', ''), `${native}/../x`])
      expect(RemoteWorkspaceBindingSchema.safeParse({ ...onA, nativeWorkspaceId: bad }).success).toBe(false);
    expect(RemoteWorkspaceBindingSchema.safeParse({ ...onA, workspaceId: native }).success).toBe(false);
  });
});

describe('remote grants', () => {
  it('starts from nothing: a grant must name a repository and a capability', () => {
    expect(RemoteGrantSchema.safeParse({ ...grant(), repositories: {} }).success).toBe(false);
    expect(RemoteGrantSchema.safeParse({ ...grant(), repositories: { web: [] } }).success).toBe(false);
    expect(RemoteGrantSchema.safeParse({ ...grant(), repositories: { web: ['sudo'] } }).success).toBe(false);
  });

  it('checks capabilities per repository on the same host', () => {
    expect(authorizeRemote(grant(), me, 'web', 'edit', NOW)).toEqual({ ok: true });
    expect(authorizeRemote(grant(), me, 'api', 'read', NOW)).toEqual({ ok: true });
    expect(authorizeRemote(grant(), me, 'api', 'edit', NOW)).toEqual({ ok: false, reason: 'capability-not-granted' });
    expect(authorizeRemote(grant(), me, 'web', 'terminal', NOW)).toEqual({ ok: false, reason: 'capability-not-granted' });
    expect(authorizeRemote(grant(), me, 'dotfiles', 'read', NOW)).toEqual({ ok: false, reason: 'repository-not-granted' });
    expect(authorizeRemote(grant(), me, 'constructor', 'read', NOW)).toEqual({ ok: false, reason: 'repository-not-granted' });
  });

  it('never carries a grant to another host, profile or controller', () => {
    expect(authorizeRemote(grant(), { ...me, hostId: HOST_B }, 'web', 'read', NOW).ok).toBe(false);
    expect(authorizeRemote(grant(), { ...me, profileId: uuid(9) }, 'web', 'read', NOW).ok).toBe(false);
    expect(authorizeRemote(grant(), { ...me, controllerId: OTHER }, 'web', 'read', NOW)).toEqual({ ok: false, reason: 'wrong-controller' });
  });

  it('refuses revoked, expired and stale grants', () => {
    expect(authorizeRemote(undefined, me, 'web', 'read', NOW)).toEqual({ ok: false, reason: 'revoked' });
    expect(authorizeRemote(grant({ revokedAt: NOW }), me, 'web', 'read', NOW)).toEqual({ ok: false, reason: 'revoked' });
    expect(authorizeRemote(grant({ expiresAt: NOW }), me, 'web', 'read', NOW)).toEqual({ ok: false, reason: 'expired' });
    expect(authorizeRemote(grant({ epoch: 3 }), me, 'web', 'read', NOW)).toEqual({ ok: false, reason: 'stale-grant' });
  });
});

describe('remote event filtering', () => {
  const scope = { hostId: HOST_A, profileId: PROFILE, repositoryId: 'web' } as const;

  it('sends events only for granted repositories, errors and metadata included', () => {
    for (const kind of ['transcript', 'metadata', 'error', 'files', 'git'] as const) {
      expect(remoteEventVisible(grant(), me, { ...scope, kind }, NOW).ok).toBe(true);
      expect(remoteEventVisible(grant(), me, { ...scope, repositoryId: 'dotfiles', kind }, NOW).ok).toBe(false);
    }
    expect(remoteEventVisible(grant(), me, { ...scope, kind: 'terminal' }, NOW).ok).toBe(false);
    expect(remoteEventVisible(grant(), me, { ...scope, hostId: HOST_B, kind: 'transcript' }, NOW).ok).toBe(false);
  });

  it('routes a permission prompt only to the controller that started the turn', () => {
    expect(remoteEventVisible(grant(), me, { ...scope, kind: 'permission', turnOwnerId: ME }, NOW).ok).toBe(true);
    expect(remoteEventVisible(grant(), me, { ...scope, kind: 'permission', turnOwnerId: OTHER }, NOW))
      .toEqual({ ok: false, reason: 'not-turn-owner' });
    expect(remoteEventVisible(grant(), me, { ...scope, repositoryId: 'api', kind: 'permission', turnOwnerId: ME }, NOW).ok).toBe(false);
  });

  it('stops outbound prompts once revocation lands mid-flight', () => {
    let current: RemoteGrant | undefined = grant();
    const visible = () => remoteEventVisible(current, me, { ...scope, kind: 'permission', turnOwnerId: ME }, NOW);
    expect(visible().ok).toBe(true);
    current = grant({ revokedAt: NOW - 1 });
    expect(visible()).toEqual({ ok: false, reason: 'revoked' });
    current = undefined;
    expect(visible()).toEqual({ ok: false, reason: 'revoked' });
  });
});

describe('remote permission and question answers', () => {
  const pending = (kind: RemotePendingAnswer['kind'], change: Partial<RemotePendingAnswer> = {}): RemotePendingAnswer => ({
    requestId: 'perm-1', repositoryId: 'web', turnOwnerId: ME, resolverEpoch: 4, kind, ...change,
  });
  const answer = { requestId: 'perm-1', resolverEpoch: 4 };

  it.each(['permission', 'question'] as const)('accepts the turn owner answering its own %s', kind => {
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer, NOW)).toEqual({ ok: true });
  });

  it.each(['permission', 'question'] as const)('refuses a %s answer from the wrong controller, request or resolver', kind => {
    const other = { ...me, controllerId: OTHER };
    expect(authorizeRemoteAnswer(grant({ controllerId: OTHER }), other, pending(kind), answer, NOW))
      .toEqual({ ok: false, reason: 'not-turn-owner' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), { ...answer, requestId: 'perm-2' }, NOW))
      .toEqual({ ok: false, reason: 'wrong-request' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), { ...answer, resolverEpoch: 3 }, NOW))
      .toEqual({ ok: false, reason: 'stale-resolver' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind, { repositoryId: 'api' }), answer, NOW))
      .toEqual({ ok: false, reason: 'capability-not-granted' });
  });

  it('refuses an answer that arrives after revocation, even for the turn owner', () => {
    expect(authorizeRemoteAnswer(grant({ revokedAt: NOW - 1 }), me, pending('question'), answer, NOW))
      .toEqual({ ok: false, reason: 'revoked' });
    expect(authorizeRemoteAnswer(grant({ epoch: 3 }), me, pending('permission'), answer, NOW))
      .toEqual({ ok: false, reason: 'stale-grant' });
  });
});

describe('remote version handshake and event cursor', () => {
  it('negotiates the highest common version and refuses a mismatch', () => {
    expect(RemoteHelloSchema.safeParse({ protocol: REMOTE_PROTOCOL, versions: [1, 2] }).success).toBe(true);
    expect(RemoteHelloSchema.safeParse({ protocol: 'zeros.cloud.v2', versions: [1] }).success).toBe(false);
    expect(RemoteHelloSchema.safeParse({ protocol: REMOTE_PROTOCOL, versions: [] }).success).toBe(false);
    expect(negotiateRemoteVersion([1, 2, 3], [2, 3, 4])).toEqual({ version: 3 });
    expect(negotiateRemoteVersion([1], [2])).toEqual({ error: 'version-mismatch' });
    expect(negotiateRemoteVersion([0, -1], [0, -1])).toEqual({ error: 'version-mismatch' });
  });

  const cursor = RemoteEventCursorSchema.parse({ hostId: HOST_A, profileId: PROFILE, controllerId: ME, grantEpoch: 2, sequence: 41 });

  it('resumes only for the cursor owner on the same profile and grant epoch', () => {
    expect(authorizeRemoteResume(grant(), me, cursor, NOW)).toEqual({ ok: true });
    expect(authorizeRemoteResume(grant(), me, { ...cursor, controllerId: OTHER }, NOW)).toEqual({ ok: false, reason: 'wrong-controller' });
    expect(authorizeRemoteResume(grant(), me, { ...cursor, profileId: uuid(9) }, NOW)).toEqual({ ok: false, reason: 'wrong-host' });
    expect(authorizeRemoteResume(grant(), me, { ...cursor, hostId: HOST_B }, NOW)).toEqual({ ok: false, reason: 'wrong-host' });
    expect(authorizeRemoteResume(grant(), me, { ...cursor, grantEpoch: 1 }, NOW)).toEqual({ ok: false, reason: 'stale-grant' });
    expect(authorizeRemoteResume(grant({ epoch: 3 }), { ...me, grantEpoch: 3 }, cursor, NOW)).toEqual({ ok: false, reason: 'stale-grant' });
    expect(authorizeRemoteResume(grant(), me, { ...cursor, sequence: -1 }, NOW)).toEqual({ ok: false, reason: 'invalid-request' });
  });

  it('refuses to resume after revocation or expiry', () => {
    expect(authorizeRemoteResume(grant({ revokedAt: NOW - 1 }), me, cursor, NOW)).toEqual({ ok: false, reason: 'revoked' });
    expect(authorizeRemoteResume(grant({ expiresAt: NOW }), me, cursor, NOW)).toEqual({ ok: false, reason: 'expired' });
    expect(authorizeRemoteResume(undefined, me, cursor, NOW)).toEqual({ ok: false, reason: 'revoked' });
  });
});

describe('remote operation receipts', () => {
  const OP = uuid(20);
  const base: Omit<RemoteOperationRequest, 'payloadDigest'> = {
    operationId: OP, principal: me, destination: { hostId: HOST_A, workspaceId: WS },
    repositoryId: 'web', capability: 'run-agent', operation: 'agent.send',
  };
  const request: RemoteOperationRequest = RemoteOperationRequestSchema.parse({ ...base, payloadDigest: digest('a') });
  const receipt = (change: Partial<RemoteOperationReceipt> = {}): RemoteOperationReceipt => RemoteOperationReceiptSchema.parse({
    operationId: OP, controllerId: ME, hostId: HOST_A, profileId: PROFILE, payloadDigest: digest('a'), state: 'succeeded', recordedAt: NOW, ...change,
  });
  const memoryLedger = (seed?: RemoteOperationReceipt) => {
    const rows = new Map<string, RemoteOperationReceipt>(seed ? [[seed.operationId, seed]] : []);
    let executions = 0;
    const ledger: RemoteOperationLedger = {
      async claim(next) {
        await Promise.resolve();
        const existing = rows.get(next.operationId);
        if (existing) return existing;
        rows.set(next.operationId, next);
        executions += 1;
        return undefined;
      },
    };
    return { ledger, rows, executions: () => executions };
  };

  it('admits two concurrent submissions of one operation exactly once', async () => {
    const { ledger, executions } = memoryLedger();
    const results = await Promise.all([1, 2, 3].map(() => acceptRemoteOperation(ledger, request, grant(), NOW)));
    expect(results.filter(r => r.action === 'execute')).toHaveLength(1);
    expect(results.filter(r => r.action === 'report-unknown')).toHaveLength(2);
    expect(executions()).toBe(1);
  });

  it('replays a finished outcome and never re-executes an accepted or unknown one', async () => {
    expect((await acceptRemoteOperation(memoryLedger(receipt()).ledger, request, grant(), NOW))).toEqual({ action: 'replay', receipt: receipt() });
    expect((await acceptRemoteOperation(memoryLedger(receipt({ state: 'failed' })).ledger, request, grant(), NOW)).action).toBe('replay');
    for (const state of ['accepted', 'unknown'] as const)
      expect((await acceptRemoteOperation(memoryLedger(receipt({ state })).ledger, request, grant(), NOW)).action).toBe('report-unknown');
  });

  it('rejects the same id with another payload or identity', () => {
    expect(reconcileRemoteOperation(receipt({ payloadDigest: digest('b') }), request)).toEqual({ action: 'reject', reason: 'payload-changed' });
    expect(reconcileRemoteOperation(receipt({ controllerId: OTHER }), request)).toEqual({ action: 'reject', reason: 'identity-changed' });
    expect(reconcileRemoteOperation(receipt({ profileId: uuid(9) }), request)).toEqual({ action: 'reject', reason: 'identity-changed' });
  });

  it('validates the request before anything is claimed', async () => {
    const { ledger, rows } = memoryLedger();
    for (const bad of [
      { ...request, operationId: 'not-a-uuid' }, { ...request, payloadDigest: 'not-a-digest' },
      { ...request, capability: 'sudo' }, { ...request, extra: true }, null,
    ])
      expect(await acceptRemoteOperation(ledger, bad, grant(), NOW)).toEqual({ action: 'reject', reason: 'invalid-request' });
    expect(rows.size).toBe(0);
  });

  it('authorizes from the request: its destination, repository and capability', async () => {
    const { ledger, rows } = memoryLedger();
    expect(await acceptRemoteOperation(ledger, { ...request, destination: { hostId: HOST_B, workspaceId: WS } }, grant(), NOW))
      .toEqual({ action: 'reject', reason: 'wrong-host' });
    expect(await acceptRemoteOperation(ledger, { ...request, repositoryId: 'api' }, grant(), NOW))
      .toEqual({ action: 'reject', reason: 'capability-not-granted' });
    expect(await acceptRemoteOperation(ledger, { ...request, capability: 'terminal' }, grant(), NOW))
      .toEqual({ action: 'reject', reason: 'capability-not-granted' });
    expect(rows.size).toBe(0);
  });

  it('rechecks authorization before replaying a recorded outcome', async () => {
    expect(await acceptRemoteOperation(memoryLedger(receipt()).ledger, request, grant({ revokedAt: NOW - 1 }), NOW))
      .toEqual({ action: 'reject', reason: 'revoked' });
  });

  it('binds the canonical digest input to every field that decides the outcome', () => {
    const params = { prompt: 'hi', options: { b: 2, a: 1 } };
    const input = canonicalRemoteOperationInput(base, params);
    expect(canonicalRemoteOperationInput(base, { options: { a: 1, b: 2 }, prompt: 'hi' })).toBe(input);
    expect(JSON.parse(input).v).toBe(1);
    for (const change of [
      { operation: 'agent.cancel' }, { repositoryId: 'api' }, { capability: 'edit' as const },
      { destination: { hostId: HOST_A, workspaceId: uuid(40) } }, { principal: { ...me, controllerId: OTHER } },
      { operationId: uuid(21) },
    ])
      expect(canonicalRemoteOperationInput({ ...base, ...change }, params)).not.toBe(input);
    expect(canonicalRemoteOperationInput(base, { ...params, prompt: 'bye' })).not.toBe(input);
    expect(() => canonicalRemoteOperationInput(base, { n: Number.NaN })).toThrow();
  });
});
