import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  acceptRemoteOperation, authorizeRemoteHost, canonicalRemoteOperationInput, lookupRemoteOperationStatus, remoteHostOperationPermission,
  remoteOperationCapability, RemoteCapabilitySchema, RemoteDestinationSchema, RemoteGrantSchema,
  type RemoteDestination, type RemoteGrant, type RemoteOperationReceipt, type RemotePrincipal,
} from '../remote-host';
import { RemoteGrantSummarySchema } from '../remote-pairing';
import { RemoteSessionCapabilitySchema } from '../remote-agents';
import { REMOTE_OPERATION_REVISIONS } from '../remote-operation-catalog';
import { REPOSITORY_PREPARE_FAILURES, RepositoryPrepareV2ParamsSchema, RepositoryCancelPrepareParamsSchema, RepositoryPrepareParamsSchema, RepositoryPrepareResultSchema } from '../remote-repositories';

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const HOST = uuid(1), PROFILE = uuid(2), ME = uuid(3), OPERATION = uuid(4), WS = uuid(5);
const NOW = 1_800_000_000_000;
const sha256 = (input: string) => createHash('sha256').update(input).digest('hex');
const me: RemotePrincipal = { hostId: HOST, profileId: PROFILE, controllerId: ME, grantEpoch: 1 };
const preparation = { sources: ['https://git.example/org'], capabilities: ['read', 'create-workspace'] };
const grant = (change: object = {}): RemoteGrant => RemoteGrantSchema.parse({
  hostId: HOST, profileId: PROFILE, controllerId: ME, epoch: 1, issuedAt: NOW, repositories: { web: [...RemoteCapabilitySchema.options] }, ...change,
});
const params = { source: 'https://git.example/org/web' };

function accept(current: RemoteGrant | undefined, options: {
  operation?: string; destination?: RemoteDestination; receipts?: Map<string, RemoteOperationReceipt>; params?: unknown;
} = {}) {
  const receipts = options.receipts ?? new Map<string, RemoteOperationReceipt>();
  const sent = options.params ?? params;
  const unsigned = {
    operationId: OPERATION, principal: me, operation: options.operation ?? 'repository.prepare',
    destination: options.destination ?? { kind: 'host' as const, hostId: HOST },
  };
  const shared = {
    input: { ...unsigned, payloadDigest: sha256(canonicalRemoteOperationInput(unsigned, sent)) }, params: sent,
    authenticated: me, grant: () => current, binding: () => undefined, digest: sha256, now: () => NOW,
  };
  return {
    receipts,
    run: () => acceptRemoteOperation({ ...shared, ledger: {
      claim(receipt) {
        const existing = receipts.get(receipt.operationId);
        if (!existing) receipts.set(receipt.operationId, receipt);
        return existing;
      },
      settle(id, state, recordedAt, outcome) {
        receipts.set(id, { ...receipts.get(id)!, state, recordedAt, ...(outcome ? { outcome } : {}) });
      },
    } }),
    status: () => lookupRemoteOperationStatus({ ...shared, receipts: { get: id => receipts.get(id) } }),
  };
}

describe('host preparation permission', () => {
  it('is apart from every repository capability, so no existing grant holds it', async () => {
    expect(RemoteCapabilitySchema.options).not.toContain('prepare-repository');
    expect(remoteOperationCapability('repository.prepare')).toBeUndefined();
    for (const name of ['repository.prepare', 'repository.cancelPrepare']) expect(remoteHostOperationPermission(name)).toBe('prepare-repository');
    for (const name of ['workspace.create', 'toString', '__proto__']) expect(remoteHostOperationPermission(name)).toBeUndefined();
    const refused = accept(grant());
    expect(await refused.run()).toEqual({ action: 'reject', reason: 'capability-not-granted' });
    expect(refused.receipts.size).toBe(0);
  });

  it('admits a grant that names no repository only beside the permission', () => {
    expect(RemoteGrantSchema.safeParse({ ...grant(), repositories: {} }).success).toBe(false);
    expect(authorizeRemoteHost(grant({ repositories: {}, preparation }), me, 'prepare-repository', NOW)).toEqual({ ok: true });
    for (const bad of [{ ...preparation, sources: [] }, { ...preparation, capabilities: ['sudo'] }, { ...preparation, extra: 1 }])
      expect(RemoteGrantSchema.safeParse({ ...grant(), preparation: bad }).success).toBe(false);
    expect(RemoteGrantSummarySchema.parse({ grantEpoch: 1, repositories: {} })).toEqual({ grantEpoch: 1, repositories: {} });
    expect(RemoteGrantSummarySchema.safeParse({ grantEpoch: 1, repositories: {}, preparation }).success).toBe(false);
  });

  it.each([
    ['another epoch', { epoch: 2 }, 'stale-grant'], ['a revoked grant', { revokedAt: NOW }, 'revoked'], ['a lapsed grant', { expiresAt: NOW }, 'expired'],
  ])('refuses %s', async (_name, change, reason) => {
    expect(await accept(grant({ preparation, ...change })).run()).toEqual({ action: 'reject', reason });
  });

  it('takes a host destination and nothing else does', async () => {
    const allowed = grant({ preparation });
    for (const destination of [
      { kind: 'repository' as const, hostId: HOST, repositoryId: 'web' }, { kind: 'workspace' as const, hostId: HOST, workspaceId: WS },
    ]) expect(await accept(allowed, { destination }).run()).toEqual({ action: 'reject', reason: 'invalid-request' });
    for (const operation of ['workspace.create', 'git.stage', 'workspace.get'])
      expect(await accept(allowed, { operation, params: {} }).run()).toEqual({ action: 'reject', reason: 'invalid-request' });
    expect(await accept(allowed, { destination: { kind: 'host', hostId: uuid(9) } }).run()).toEqual({ action: 'reject', reason: 'wrong-host' });
    expect(RemoteDestinationSchema.safeParse({ kind: 'host', hostId: HOST, repositoryId: 'web' }).success).toBe(false);
  });

  it('claims one receipt per operation id and reports it without starting again', async () => {
    const allowed = accept(grant({ preparation }));
    expect(await allowed.status()).toMatchObject({ ok: true, status: { state: 'unconfirmed' } });
    expect(await allowed.run()).toMatchObject({ action: 'execute', target: { kind: 'host' }, capability: 'prepare-repository' });
    expect(await allowed.run()).toMatchObject({ action: 'report-unknown' });
    allowed.receipts.set(OPERATION, { ...allowed.receipts.get(OPERATION)!, state: 'succeeded', outcome: { result: { state: 'ready' } } });
    expect(await allowed.run()).toMatchObject({ action: 'replay' });
    expect(await allowed.status()).toMatchObject({ ok: true, status: { state: 'succeeded' }, target: { kind: 'host' } });
    expect(await accept(grant(), { receipts: allowed.receipts }).run()).toEqual({ action: 'reject', reason: 'capability-not-granted' });
  });
});

describe('repository preparation payloads', () => {
  it.each([
    'https://user@git.example/org/web', 'https://user:secret@git.example/org/web', 'http://:secret@127.0.0.1/web', 'ssh://git:secret@git.example/web',
    'https://git.example/org/web\n', 'https://git.example/a b', '', 'x'.repeat(2049),
  ])('never lets a credential or control character into a source (%#)', source => {
    expect(RepositoryPrepareParamsSchema.safeParse({ source }).success).toBe(false);
  });

  it('is strict in both directions', () => {
    expect(RepositoryPrepareParamsSchema.parse({ ...params, repositoryId: 'web' })).toEqual({ ...params, repositoryId: 'web' });
    expect(RepositoryPrepareParamsSchema.parse({ source: 'git@git.example:org/web' })).toBeTruthy();
    expect(RepositoryPrepareParamsSchema.safeParse({ ...params, folder: '/tmp' }).success).toBe(false);
    expect(RepositoryCancelPrepareParamsSchema.safeParse({ operationId: OPERATION.toUpperCase().replace('4', 'A') }).success).toBe(false);
    const ready = { state: 'ready', repositoryId: 'web', origin: 'cloned', capabilities: ['read'] };
    expect(RepositoryPrepareResultSchema.parse(ready)).toEqual(ready);
    expect(RepositoryPrepareResultSchema.safeParse({ ...ready, root: '/srv/web' }).success).toBe(false);
    const row = (repositoryId: string) => ({ repositoryId, name: repositoryId });
    expect(RepositoryPrepareResultSchema.parse({ state: 'choose', choices: [row('a'), row('b')] })).toBeTruthy();
    expect(RepositoryPrepareResultSchema.safeParse({ state: 'choose', choices: [row('a')] }).success).toBe(false);
    expect(RepositoryPrepareResultSchema.safeParse({ state: 'choose', choices: [row('a'), row('a')] }).success).toBe(false);
  });

  it('is announced by name', () => {
    expect(RemoteSessionCapabilitySchema.options).toContain('repository-preparation');
  });
});

it('distinguishes a second clone from selecting a checkout and never accepts SSH trust settings', () => {
  expect(REMOTE_OPERATION_REVISIONS['repository.prepare']).toBe(2);
  expect(RepositoryPrepareParamsSchema.parse(params)).toEqual(params);
  const second = { source: 'git@git.example:org/web', cloneAgain: true };
  expect(RepositoryPrepareParamsSchema.safeParse(second).success).toBe(false);
  expect(RepositoryPrepareV2ParamsSchema.parse(params)).toEqual(params);
  expect(RepositoryPrepareV2ParamsSchema.parse(second)).toEqual(second);
  for (const extra of [{ repositoryId: 'web' }, { cloneAgain: false }, { keyFile: 'a' }, { hostKey: 'a' }, { acceptUnknown: true }])
    expect(RepositoryPrepareV2ParamsSchema.safeParse({ ...second, ...extra }).success).toBe(false);
  expect(REPOSITORY_PREPARE_FAILURES).toHaveProperty('repository-ssh-key-missing');
  expect(REPOSITORY_PREPARE_FAILURES).toHaveProperty('repository-ssh-host-unknown');
});
