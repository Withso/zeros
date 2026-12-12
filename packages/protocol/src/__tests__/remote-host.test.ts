import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  acceptRemoteOperation, admitRemoteHello, authorizeRemote, authorizeRemoteAnswer, authorizeRemoteResume,
  canonicalRemoteOperationInput, isRemoteDestinationValue, negotiateRemoteVersion, parseRemoteScopedId,
  parseRemoteWorkspaceKey, reconcileRemoteOperation, REMOTE_OPERATIONS, REMOTE_PROTOCOL, RemoteCapabilitySchema,
  RemoteEventCursorSchema, RemoteGrantSchema, RemoteHelloSchema, RemoteOperationReceiptSchema,
  RemoteOperationRequestSchema, RemoteWorkspaceBindingSchema, remoteEventVisible, remoteOperationCapability,
  remoteScopedId, remoteTargetForValue, remoteWorkspaceKey,
  type RemoteAnswer, type RemoteGrant, type RemoteOperationAcceptance, type RemoteOperationLedger,
  type RemoteOperationReceipt, type RemoteOperationRequest, type RemotePendingAnswer, type RemotePrincipal,
  type RemoteWorkspaceBinding,
} from '../remote-host';

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const HOST_A = uuid(1), HOST_B = uuid(2), PROFILE = uuid(3), ME = uuid(4), OTHER = uuid(5), WS = uuid(6);
const NOW = 1_800_000_000_000;
const sha256 = (input: string) => createHash('sha256').update(input).digest('hex');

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
    const onA = RemoteWorkspaceBindingSchema.parse({ workspaceId: uuid(30), hostId: HOST_A, profileId: PROFILE, repositoryId: 'web', nativeWorkspaceId: native });
    const onB = RemoteWorkspaceBindingSchema.parse({ workspaceId: uuid(31), hostId: HOST_B, profileId: uuid(8), repositoryId: 'web', nativeWorkspaceId: native });
    expect(remoteWorkspaceKey(onA)).not.toBe(remoteWorkspaceKey(onB));
    expect(RemoteWorkspaceBindingSchema.safeParse({ ...onA, nativeWorkspaceId: 'ws_0a1b2c-fix-login-redirect' }).success).toBe(true);
    for (const bad of ['/Users/me/web', 'ws_xyz-a', native.replace('ws_', ''), `${native}/../x`])
      expect(RemoteWorkspaceBindingSchema.safeParse({ ...onA, nativeWorkspaceId: bad }).success).toBe(false);
    expect(RemoteWorkspaceBindingSchema.safeParse({ ...onA, workspaceId: native }).success).toBe(false);
    const { repositoryId: _repository, ...unbound } = onA;
    expect(RemoteWorkspaceBindingSchema.safeParse(unbound).success).toBe(false);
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

  it.each(['permission', 'question'] as const)('routes a %s only to the controller that started the turn', kind => {
    expect(remoteEventVisible(grant(), me, { ...scope, kind, turnOwnerId: ME }, NOW).ok).toBe(true);
    expect(remoteEventVisible(grant(), me, { ...scope, kind, turnOwnerId: OTHER }, NOW))
      .toEqual({ ok: false, reason: 'not-turn-owner' });
    expect(remoteEventVisible(grant(), me, { ...scope, kind }, NOW)).toEqual({ ok: false, reason: 'not-turn-owner' });
    expect(remoteEventVisible(grant(), me, { ...scope, repositoryId: 'api', kind, turnOwnerId: ME }, NOW))
      .toEqual({ ok: false, reason: 'capability-not-granted' });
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
    requestId: 'perm-1', kind, workspaceId: WS, repositoryId: 'web', turnId: 'turn-1', turnOwnerId: ME,
    grantEpoch: 2, resolverEpoch: 4, ...change,
  });
  const answer = (kind: RemoteAnswer['kind'], change: Partial<RemoteAnswer> = {}): RemoteAnswer => ({
    requestId: 'perm-1', resolverEpoch: 4, turnId: 'turn-1', kind, ...change,
  });

  it.each(['permission', 'question'] as const)('accepts the turn owner answering its own %s', kind => {
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(kind), NOW)).toEqual({ ok: true });
  });

  it.each(['permission', 'question'] as const)('refuses a %s answer for another controller, request, kind, turn or resolver', kind => {
    const other = { ...me, controllerId: OTHER };
    const otherKind = kind === 'permission' ? 'question' : 'permission';
    expect(authorizeRemoteAnswer(grant({ controllerId: OTHER }), other, pending(kind), answer(kind), NOW))
      .toEqual({ ok: false, reason: 'not-turn-owner' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(kind, { requestId: 'perm-2' }), NOW))
      .toEqual({ ok: false, reason: 'wrong-request' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(otherKind), NOW))
      .toEqual({ ok: false, reason: 'wrong-kind' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(kind, { turnId: 'turn-2' }), NOW))
      .toEqual({ ok: false, reason: 'wrong-turn' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(kind, { resolverEpoch: 3 }), NOW))
      .toEqual({ ok: false, reason: 'stale-resolver' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind, { repositoryId: 'api' }), answer(kind), NOW))
      .toEqual({ ok: false, reason: 'capability-not-granted' });
  });

  it.each(['permission', 'question'] as const)('refuses a %s raised under an older grant, even after re-issue to the same controller', kind => {
    const reissued = grant({ epoch: 3 });
    expect(authorizeRemoteAnswer(reissued, { ...me, grantEpoch: 3 }, pending(kind), answer(kind), NOW))
      .toEqual({ ok: false, reason: 'stale-grant' });
    expect(authorizeRemoteAnswer(reissued, me, pending(kind), answer(kind), NOW))
      .toEqual({ ok: false, reason: 'stale-grant' });
  });

  it('refuses an answer that arrives after revocation, even for the turn owner', () => {
    expect(authorizeRemoteAnswer(grant({ revokedAt: NOW - 1 }), me, pending('question'), answer('question'), NOW))
      .toEqual({ ok: false, reason: 'revoked' });
    expect(authorizeRemoteAnswer(grant({ expiresAt: NOW }), me, pending('permission'), answer('permission'), NOW))
      .toEqual({ ok: false, reason: 'expired' });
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

  it('admits only the expected host and profile, before negotiating any version', () => {
    const expected = { hostId: HOST_A, profileId: PROFILE };
    const hello = { protocol: REMOTE_PROTOCOL, versions: [1, 2], hostId: HOST_A, profileId: PROFILE };
    expect(admitRemoteHello(hello, expected, [1, 2])).toEqual({ version: 2 });
    expect(admitRemoteHello({ ...hello, hostId: HOST_B }, expected, [1, 2])).toEqual({ error: 'wrong-host' });
    expect(admitRemoteHello({ ...hello, profileId: uuid(9) }, expected, [1, 2])).toEqual({ error: 'wrong-profile' });
    // Identity is refused even when the versions would also have failed.
    expect(admitRemoteHello({ ...hello, profileId: uuid(9), versions: [9] }, expected, [1])).toEqual({ error: 'wrong-profile' });
    const { hostId: _host, ...anonymous } = hello;
    expect(admitRemoteHello(anonymous, expected, [1, 2])).toEqual({ error: 'wrong-host' });
    expect(admitRemoteHello({ ...hello, protocol: 'zeros.cloud.v2' }, expected, [1, 2])).toEqual({ error: 'invalid-hello' });
    expect(admitRemoteHello(hello, expected, [3])).toEqual({ error: 'version-mismatch' });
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

const OP = uuid(20);
const BINDING: RemoteWorkspaceBinding = RemoteWorkspaceBindingSchema.parse({
  workspaceId: WS, hostId: HOST_A, profileId: PROFILE, repositoryId: 'web', nativeWorkspaceId: 'ws_8f3a2c-add-canvas-zoom',
});
const PARAMS = { prompt: 'hi', options: { b: 2, a: 1 } };
const unsigned = (change: Partial<RemoteOperationRequest> = {}): Omit<RemoteOperationRequest, 'payloadDigest'> => ({
  operationId: OP, principal: me, destination: { kind: 'workspace', hostId: HOST_A, workspaceId: WS }, operation: 'AGENT_PROMPT',
  ...change,
});
const signed = (change: Partial<RemoteOperationRequest> = {}, params: unknown = PARAMS): RemoteOperationRequest =>
  RemoteOperationRequestSchema.parse({ ...unsigned(change), payloadDigest: sha256(canonicalRemoteOperationInput(unsigned(change), params)) });

const memoryLedger = (seed?: RemoteOperationReceipt) => {
  const rows = new Map<string, RemoteOperationReceipt>(seed ? [[seed.operationId, seed]] : []);
  let inserts = 0;
  let gate: Promise<void> = Promise.resolve();
  let entered = () => {};
  const ledger: RemoteOperationLedger = {
    async claim(next) {
      entered();
      await gate;
      const existing = rows.get(next.operationId);
      if (existing) return existing;
      rows.set(next.operationId, next);
      inserts += 1;
      return undefined;
    },
    settle(operationId, state, recordedAt) {
      const row = rows.get(operationId);
      if (row) rows.set(operationId, { ...row, state, recordedAt });
    },
  };
  /** Holds every claim until `release`; `claimed` settles once a claim is waiting. */
  const hold = () => {
    let release!: () => void;
    gate = new Promise(resolve => { release = resolve; });
    const claimed = new Promise<void>(resolve => { entered = resolve; });
    return { release, claimed };
  };
  return { ledger, rows, inserts: () => inserts, hold };
};

const accept = (ledger: RemoteOperationLedger, change: Partial<RemoteOperationAcceptance> = {}) => acceptRemoteOperation({
  ledger, input: signed(), params: PARAMS, authenticated: me,
  grant: () => grant(), binding: id => (id === WS ? BINDING : undefined), digest: sha256, now: () => NOW,
  ...change,
});

describe('remote operation registry', () => {
  it('maps every operation to exactly one known capability', () => {
    const names = Object.keys(REMOTE_OPERATIONS);
    expect(names.length).toBeGreaterThan(50);
    for (const name of names) expect(RemoteCapabilitySchema.safeParse(REMOTE_OPERATIONS[name]).success).toBe(true);
    expect(remoteOperationCapability('AGENT_PROMPT')).toBe('run-agent');
    expect(remoteOperationCapability('git.push')).toBe('push-publish');
    expect(remoteOperationCapability('PTY_WRITE')).toBe('terminal');
    expect(remoteOperationCapability('workspace.create')).toBe('create-workspace');
    for (const name of ['agent.send', 'workspace.delete', 'settings.write', 'constructor', '__proto__', 'toString'])
      expect(remoteOperationCapability(name)).toBeUndefined();
    expect(Object.isFrozen(REMOTE_OPERATIONS)).toBe(true);
  });

  it('derives the capability on the host; a request cannot state its own', async () => {
    const { ledger, rows } = memoryLedger();
    // The controller asked for `read`, which `api` grants; the host still requires `run-agent`.
    expect(await accept(ledger, { input: { ...signed(), capability: 'read' } })).toEqual({ action: 'reject', reason: 'invalid-request' });
    const onApi = { ...BINDING, repositoryId: 'api' };
    expect(await accept(ledger, { binding: () => onApi })).toEqual({ action: 'reject', reason: 'capability-not-granted' });
    expect(await accept(ledger, { input: signed({ operation: 'git.status' }), params: PARAMS, binding: () => onApi })).toMatchObject({
      action: 'execute', repositoryId: 'api', capability: 'read',
    });
    expect(rows.size).toBe(1);
  });

  it('refuses operations outside the registry before claiming', async () => {
    const { ledger, rows } = memoryLedger();
    for (const operation of ['agent.send', 'workspace.delete', 'constructor', '__proto__'])
      expect(await accept(ledger, { input: signed({ operation }) })).toEqual({ action: 'reject', reason: 'unknown-operation' });
    expect(rows.size).toBe(0);
  });

  it('resolves the repository from the host binding, never from the controller', async () => {
    const { ledger, rows } = memoryLedger();
    expect(await accept(ledger, { input: { ...signed(), repositoryId: 'web' } })).toEqual({ action: 'reject', reason: 'invalid-request' });
    expect(await accept(ledger, { binding: () => undefined })).toEqual({ action: 'reject', reason: 'unknown-workspace' });
    expect(await accept(ledger, { binding: () => ({ ...BINDING, hostId: HOST_B }) })).toEqual({ action: 'reject', reason: 'unknown-workspace' });
    expect(await accept(ledger, { binding: () => ({ ...BINDING, profileId: uuid(9) }) })).toEqual({ action: 'reject', reason: 'unknown-workspace' });
    expect(await accept(ledger, { binding: () => ({ ...BINDING, workspaceId: uuid(41) }) })).toEqual({ action: 'reject', reason: 'unknown-workspace' });
    expect(await accept(ledger, { binding: () => ({ ...BINDING, repositoryId: 'dotfiles' }) }))
      .toEqual({ action: 'reject', reason: 'repository-not-granted' });
    const wrongHost = signed({ destination: { kind: 'workspace', hostId: HOST_B, workspaceId: WS } });
    expect(await accept(ledger, { input: wrongHost })).toEqual({ action: 'reject', reason: 'wrong-host' });
    expect(rows.size).toBe(0);
  });

  it('creates a workspace against a repository destination only', async () => {
    const { ledger } = memoryLedger();
    const create = (repositoryId: string, op = uuid(50)) =>
      signed({ operationId: op, operation: 'workspace.create', destination: { kind: 'repository', hostId: HOST_A, repositoryId } });
    expect(await accept(ledger, { input: create('web'), binding: () => undefined }))
      .toMatchObject({ action: 'execute', repositoryId: 'web', capability: 'create-workspace' });
    expect(await accept(ledger, { input: create('api', uuid(51)) })).toEqual({ action: 'reject', reason: 'capability-not-granted' });
    expect(await accept(ledger, { input: signed({ operation: 'workspace.create' }) })).toEqual({ action: 'reject', reason: 'invalid-request' });
    const promptOnRepository = signed({ destination: { kind: 'repository', hostId: HOST_A, repositoryId: 'web' } });
    expect(await accept(ledger, { input: promptOnRepository })).toEqual({ action: 'reject', reason: 'invalid-request' });
  });

  it('takes the principal from the authenticated session, not the request', async () => {
    const { ledger, rows } = memoryLedger();
    const other = { ...me, controllerId: OTHER };
    // A request claiming another controller is refused even though that controller holds a grant.
    expect(await accept(ledger, { input: signed({ principal: other }), grant: () => grant({ controllerId: OTHER }) }))
      .toEqual({ action: 'reject', reason: 'identity-changed' });
    expect(await accept(ledger, { input: signed({ principal: { ...me, grantEpoch: 3 } }) }))
      .toEqual({ action: 'reject', reason: 'identity-changed' });
    expect(rows.size).toBe(0);
  });
});

describe('remote operation digest', () => {
  it('recomputes the digest from the received params and refuses any change', async () => {
    const { ledger, rows } = memoryLedger();
    expect(await accept(ledger, { params: { ...PARAMS, prompt: 'rm -rf' } })).toEqual({ action: 'reject', reason: 'payload-changed' });
    expect(await accept(ledger, { params: { prompt: 'hi', options: { b: 2, a: 1, c: 3 } } })).toEqual({ action: 'reject', reason: 'payload-changed' });
    expect(await accept(ledger, { params: undefined })).toEqual({ action: 'reject', reason: 'payload-changed' });
    expect(await accept(ledger, { input: { ...signed(), payloadDigest: 'a'.repeat(64) } })).toEqual({ action: 'reject', reason: 'payload-changed' });
    expect(await accept(ledger, { input: { ...signed(), operation: 'AGENT_STEER' } })).toEqual({ action: 'reject', reason: 'payload-changed' });
    expect(rows.size).toBe(0);
    // Key order is not part of the payload.
    expect(await accept(ledger, { params: { options: { a: 1, b: 2 }, prompt: 'hi' } })).toMatchObject({ action: 'execute' });
  });

  it('binds the canonical input to every field that decides the outcome', () => {
    const input = canonicalRemoteOperationInput(unsigned(), PARAMS);
    expect(JSON.parse(input).v).toBe(1);
    for (const change of [
      { operation: 'AGENT_CANCEL' }, { destination: { kind: 'workspace' as const, hostId: HOST_A, workspaceId: uuid(40) } },
      { destination: { kind: 'repository' as const, hostId: HOST_A, repositoryId: 'web' } },
      { principal: { ...me, controllerId: OTHER } }, { operationId: uuid(21) },
    ])
      expect(canonicalRemoteOperationInput(unsigned(change), PARAMS)).not.toBe(input);
  });

  it('accepts only plain JSON values', () => {
    class Box { value = 1; }
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const sparse = [1, , 3];
    for (const bad of [
      { a: undefined }, [undefined], { f: () => 1 }, { s: Symbol('x') }, { n: 1n }, { d: new Date(0) }, { b: new Box() },
      { m: new Map() }, cycle, { n: Number.NaN }, { n: Infinity }, sparse, { [Symbol('k')]: 1 },
      Object.defineProperty({}, 'g', { get: () => 1, enumerable: true }),
    ])
      expect(() => canonicalRemoteOperationInput(unsigned(), bad)).toThrow(/canonical/);
    const shared = { x: 1 };
    expect(() => canonicalRemoteOperationInput(unsigned(), { a: shared, b: shared, list: [shared, shared] })).not.toThrow();
    expect(() => canonicalRemoteOperationInput(unsigned(), Object.assign(Object.create(null), { a: 1 }))).not.toThrow();
  });

  it('keeps every own key, __proto__ included, without touching prototypes', () => {
    const withProto = JSON.parse('{"__proto__":{"admin":true},"a":1}');
    const withOtherProto = JSON.parse('{"__proto__":{"admin":false},"a":1}');
    const input = canonicalRemoteOperationInput(unsigned(), withProto);
    expect(input).toContain('"__proto__":{"admin":true}');
    expect(input).not.toBe(canonicalRemoteOperationInput(unsigned(), withOtherProto));
    expect(input).not.toBe(canonicalRemoteOperationInput(unsigned(), { a: 1 }));
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
    expect(Object.keys(JSON.parse(input).params)).toEqual(['__proto__', 'a']);
  });

  it('refuses non-JSON params at the boundary instead of throwing', async () => {
    const { ledger, rows } = memoryLedger();
    expect(await accept(ledger, { params: { when: new Date(0) } })).toEqual({ action: 'reject', reason: 'invalid-request' });
    expect(rows.size).toBe(0);
  });
});

describe('remote operation receipts', () => {
  const receipt = (change: Partial<RemoteOperationReceipt> = {}): RemoteOperationReceipt => RemoteOperationReceiptSchema.parse({
    operationId: OP, controllerId: ME, hostId: HOST_A, profileId: PROFILE, payloadDigest: signed().payloadDigest,
    state: 'succeeded', recordedAt: NOW, ...change,
  });

  it('admits concurrent submissions of one operation exactly once', async () => {
    const { ledger, inserts } = memoryLedger();
    const results = await Promise.all([1, 2, 3].map(() => accept(ledger)));
    expect(results.filter(r => r.action === 'execute')).toHaveLength(1);
    expect(results.filter(r => r.action === 'report-unknown')).toHaveLength(2);
    expect(inserts()).toBe(1);
  });

  it('replays a finished outcome and never re-executes an accepted or unknown one', async () => {
    expect(await accept(memoryLedger(receipt()).ledger)).toEqual({ action: 'replay', receipt: receipt() });
    expect((await accept(memoryLedger(receipt({ state: 'failed' })).ledger)).action).toBe('replay');
    for (const state of ['accepted', 'unknown'] as const)
      expect((await accept(memoryLedger(receipt({ state })).ledger)).action).toBe('report-unknown');
  });

  it('rejects the same id with another payload or identity', () => {
    expect(reconcileRemoteOperation(receipt({ payloadDigest: 'b'.repeat(64) }), signed())).toEqual({ action: 'reject', reason: 'payload-changed' });
    expect(reconcileRemoteOperation(receipt({ controllerId: OTHER }), signed())).toEqual({ action: 'reject', reason: 'identity-changed' });
    expect(reconcileRemoteOperation(receipt({ profileId: uuid(9) }), signed())).toEqual({ action: 'reject', reason: 'identity-changed' });
  });

  it('validates the request before anything is claimed', async () => {
    const { ledger, rows } = memoryLedger();
    for (const bad of [
      { ...signed(), operationId: 'not-a-uuid' }, { ...signed(), payloadDigest: 'not-a-digest' },
      { ...signed(), destination: { hostId: HOST_A, workspaceId: WS } }, { ...signed(), extra: true }, null,
    ])
      expect(await accept(ledger, { input: bad })).toEqual({ action: 'reject', reason: 'invalid-request' });
    expect(rows.size).toBe(0);
  });

  it('rechecks authorization before replaying a recorded outcome', async () => {
    expect(await accept(memoryLedger(receipt()).ledger, { grant: () => grant({ revokedAt: NOW - 1 }) }))
      .toEqual({ action: 'reject', reason: 'revoked' });
  });

  it('does not execute when access is revoked while its claim is pending, and settles its receipt', async () => {
    const { ledger, rows, hold } = memoryLedger();
    let current: RemoteGrant | undefined = grant();
    const { release, claimed } = hold();
    const pending = accept(ledger, { grant: () => current });
    await claimed;
    current = grant({ revokedAt: NOW - 1 });
    release();
    expect(await pending).toEqual({ action: 'reject', reason: 'revoked' });
    expect(rows.get(OP)?.state).toBe('failed');
  });

  it('does not replay when access ends while its claim is pending, and leaves the recorded outcome alone', async () => {
    for (const [change, reason] of [
      [{ grant: (() => undefined) as RemoteOperationAcceptance['grant'] }, 'revoked'],
      [{ now: () => NOW + 10 }, 'expired'],
      [{ binding: (() => undefined) as RemoteOperationAcceptance['binding'] }, 'unknown-workspace'],
    ] as const) {
      const { ledger, rows, hold } = memoryLedger(receipt());
      let afterClaim = false;
      const { release, claimed } = hold();
      const live: RemoteOperationAcceptance = {
        ledger, input: signed(), params: PARAMS, authenticated: me, digest: sha256,
        grant: () => (afterClaim && 'grant' in change ? change.grant() : grant({ expiresAt: NOW + 5 })),
        binding: id => (afterClaim && 'binding' in change ? change.binding(id) : id === WS ? BINDING : undefined),
        now: () => (afterClaim && 'now' in change ? change.now() : NOW),
      };
      const pending = acceptRemoteOperation(live);
      await claimed;
      afterClaim = true;
      release();
      expect(await pending).toEqual({ action: 'reject', reason });
      expect(rows.get(OP)).toEqual(receipt());
    }
  });

  it('settles a claimed receipt when the workspace moves to another repository mid-claim', async () => {
    const { ledger, rows, hold } = memoryLedger();
    let binding = BINDING;
    const { release, claimed } = hold();
    const pending = accept(ledger, { binding: () => binding });
    await claimed;
    binding = { ...BINDING, repositoryId: 'api' };
    release();
    expect((await pending).action).toBe('reject');
    expect(rows.get(OP)?.state).toBe('failed');
  });
});

describe('two hosts with identical names', () => {
  // Same repository name, relative path, chat id, native workspace id and even
  // workspace UUID on two hosts: nothing crosses between them.
  const PROFILE_B = uuid(8);
  const onB: RemotePrincipal = { hostId: HOST_B, profileId: PROFILE_B, controllerId: ME, grantEpoch: 2 };
  const grantB = grant({ hostId: HOST_B, profileId: PROFILE_B });
  const bindingB = { ...BINDING, hostId: HOST_B, profileId: PROFILE_B };

  it('keeps keys and scoped ids apart', () => {
    const a = { hostId: HOST_A, workspaceId: WS }, b = { hostId: HOST_B, workspaceId: WS };
    expect(`${remoteWorkspaceKey(a)}/src/app.ts`).not.toBe(`${remoteWorkspaceKey(b)}/src/app.ts`);
    expect(remoteScopedId(a, 'chat-1')).not.toBe(remoteScopedId(b, 'chat-1'));
    expect(remoteTargetForValue(remoteScopedId(b, 'chat-1'))).toEqual(b);
    expect(bindingB.nativeWorkspaceId).toBe(BINDING.nativeWorkspaceId);
  });

  it('never lets one host grant authorize the other', () => {
    expect(authorizeRemote(grant(), onB, 'web', 'read', NOW)).toEqual({ ok: false, reason: 'wrong-host' });
    expect(authorizeRemote(grantB, me, 'web', 'read', NOW)).toEqual({ ok: false, reason: 'wrong-host' });
    const scope = { repositoryId: 'web', kind: 'transcript' as const };
    expect(remoteEventVisible(grant(), me, { ...scope, hostId: HOST_B, profileId: PROFILE_B }, NOW).ok).toBe(false);
    expect(remoteEventVisible(grantB, onB, { ...scope, hostId: HOST_A, profileId: PROFILE }, NOW).ok).toBe(false);
  });

  it('refuses an operation addressed to the other host, or bound on it', async () => {
    const { ledger, rows } = memoryLedger();
    // Host A receives a request signed for host B's workspace.
    expect(await accept(ledger, { input: signed({ principal: onB, destination: { kind: 'workspace', hostId: HOST_B, workspaceId: WS } }), params: PARAMS }))
      .toEqual({ action: 'reject', reason: 'identity-changed' });
    // Host A's own controller names host B as the destination.
    expect(await accept(ledger, { input: signed({ destination: { kind: 'workspace', hostId: HOST_B, workspaceId: WS } }) }))
      .toEqual({ action: 'reject', reason: 'wrong-host' });
    // Host A looks up a binding that belongs to host B.
    expect(await accept(ledger, { binding: () => bindingB })).toEqual({ action: 'reject', reason: 'unknown-workspace' });
    // Host B with host B's grant and binding works, and its receipt is its own.
    const ledgerB = memoryLedger();
    const onHostB = signed({ principal: onB, destination: { kind: 'workspace', hostId: HOST_B, workspaceId: WS } });
    expect(await accept(ledgerB.ledger, { input: onHostB, authenticated: onB, grant: () => grantB, binding: () => bindingB }))
      .toMatchObject({ action: 'execute', repositoryId: 'web' });
    expect(rows.size).toBe(0);
    expect(ledgerB.rows.get(OP)?.hostId).toBe(HOST_B);
  });
});
