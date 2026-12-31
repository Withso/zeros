import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  acceptRemoteOperation, admitRemoteHello, canonicalRemoteJson, lookupRemoteOperationStatus, authorizeRemote, authorizeRemoteAnswer, authorizeRemoteResume,
  canonicalRemoteOperationInput, isRemoteDestinationValue, negotiateRemoteVersion, parseRemoteScopedId,
  parseRemoteWorkspaceKey, reconcileRemoteOperation, REMOTE_OPERATIONS, REMOTE_PROTOCOL, RemoteCapabilitySchema,
  RemoteEventCursorSchema, RemoteGrantSchema, RemoteHelloSchema, RemoteOperationReceiptSchema,
  RemoteOperationRequestSchema, RemoteWorkspaceBindingSchema, remoteEventVisible, remoteOperationCapability,
  remoteOperationParamsAllowed, remoteScopedId, remoteTargetForValue, remoteWorkspaceKey,
  type RemoteAnswer, type RemoteCapability, type RemoteGrant, type RemoteOperationAcceptance, type RemoteOperationLedger,
  type RemoteOperationReceipt, type RemoteOperationRequest, type RemotePendingAnswer, type RemotePrincipal,
  type RemoteStatusRequest, type RemoteWorkspaceBinding,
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
    const onA = RemoteWorkspaceBindingSchema.parse({ workspaceId: uuid(30), hostId: HOST_A, profileId: PROFILE, repositoryId: 'web', nativeWorkspaceId: native, generation: 1 });
    const onB = RemoteWorkspaceBindingSchema.parse({ workspaceId: uuid(31), hostId: HOST_B, profileId: uuid(8), repositoryId: 'web', nativeWorkspaceId: native, generation: 1 });
    expect(remoteWorkspaceKey(onA)).not.toBe(remoteWorkspaceKey(onB));
    expect(RemoteWorkspaceBindingSchema.safeParse({ ...onA, nativeWorkspaceId: 'ws_0a1b2c-fix-login-redirect' }).success).toBe(true);
    for (const bad of ['/Users/me/web', 'ws_xyz-a', native.replace('ws_', ''), `${native}/../x`])
      expect(RemoteWorkspaceBindingSchema.safeParse({ ...onA, nativeWorkspaceId: bad }).success).toBe(false);
    expect(RemoteWorkspaceBindingSchema.safeParse({ ...onA, workspaceId: native }).success).toBe(false);
    const { repositoryId: _repository, ...unbound } = onA;
    expect(RemoteWorkspaceBindingSchema.safeParse(unbound).success).toBe(false);
    const { generation: _generation, ...ungenerated } = onA;
    expect(RemoteWorkspaceBindingSchema.safeParse(ungenerated).success).toBe(false);
    for (const generation of [0, -1, 1.5]) expect(RemoteWorkspaceBindingSchema.safeParse({ ...onA, generation }).success).toBe(false);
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
    requestId: 'perm-1', kind, workspaceId: WS, repositoryId: 'web', nativeWorkspaceId: BINDING.nativeWorkspaceId,
    bindingGeneration: 1, turnId: 'turn-1', turnOwnerId: ME, grantEpoch: 2, resolverEpoch: 4, ...change,
  });
  const answer = (kind: RemoteAnswer['kind'], change: Partial<RemoteAnswer> = {}): RemoteAnswer => ({
    destination: { hostId: HOST_A, workspaceId: WS }, requestId: 'perm-1', resolverEpoch: 4, turnId: 'turn-1', kind, ...change,
  });

  it.each(['permission', 'question'] as const)('accepts the turn owner answering its own %s', kind => {
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(kind), BINDING, NOW)).toEqual({ ok: true });
  });

  it.each(['permission', 'question'] as const)('refuses a %s answer for another controller, request, kind, turn or resolver', kind => {
    const other = { ...me, controllerId: OTHER };
    const otherKind = kind === 'permission' ? 'question' : 'permission';
    expect(authorizeRemoteAnswer(grant({ controllerId: OTHER }), other, pending(kind), answer(kind), BINDING, NOW))
      .toEqual({ ok: false, reason: 'not-turn-owner' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(kind, { requestId: 'perm-2' }), BINDING, NOW))
      .toEqual({ ok: false, reason: 'wrong-request' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(otherKind), BINDING, NOW))
      .toEqual({ ok: false, reason: 'wrong-kind' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(kind, { turnId: 'turn-2' }), BINDING, NOW))
      .toEqual({ ok: false, reason: 'wrong-turn' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(kind, { resolverEpoch: 3 }), BINDING, NOW))
      .toEqual({ ok: false, reason: 'stale-resolver' });
    const onApi = { ...BINDING, repositoryId: 'api' };
    expect(authorizeRemoteAnswer(grant(), me, pending(kind, { repositoryId: 'api' }), answer(kind), onApi, NOW))
      .toEqual({ ok: false, reason: 'capability-not-granted' });
  });

  it.each(['permission', 'question'] as const)('refuses a %s raised under an older grant, even after re-issue to the same controller', kind => {
    const reissued = grant({ epoch: 3 });
    expect(authorizeRemoteAnswer(reissued, { ...me, grantEpoch: 3 }, pending(kind), answer(kind), BINDING, NOW))
      .toEqual({ ok: false, reason: 'stale-grant' });
    expect(authorizeRemoteAnswer(reissued, me, pending(kind), answer(kind), BINDING, NOW))
      .toEqual({ ok: false, reason: 'stale-grant' });
  });

  it.each(['permission', 'question'] as const)('refuses a %s answer addressed to another workspace in the same repository', kind => {
    // Two workspaces of one repository raise prompts with identical request, turn and resolver ids.
    const WS_2 = uuid(42);
    const binding2 = { ...BINDING, workspaceId: WS_2, nativeWorkspaceId: 'ws_0a1b2c-fix-login-redirect' };
    const onFirst = pending(kind);
    const onSecond = pending(kind, { workspaceId: WS_2, nativeWorkspaceId: binding2.nativeWorkspaceId });
    const toSecond = answer(kind, { destination: { hostId: HOST_A, workspaceId: WS_2 } });
    expect(authorizeRemoteAnswer(grant(), me, onSecond, toSecond, binding2, NOW)).toEqual({ ok: true });
    expect(authorizeRemoteAnswer(grant(), me, onFirst, toSecond, binding2, NOW)).toEqual({ ok: false, reason: 'wrong-workspace' });
    expect(authorizeRemoteAnswer(grant(), me, onSecond, answer(kind), BINDING, NOW)).toEqual({ ok: false, reason: 'wrong-workspace' });
    // The controller cannot borrow the other workspace's binding either.
    expect(authorizeRemoteAnswer(grant(), me, onSecond, toSecond, BINDING, NOW)).toEqual({ ok: false, reason: 'unknown-workspace' });
    expect(authorizeRemoteAnswer(grant(), me, onFirst, answer(kind, { destination: { hostId: HOST_B, workspaceId: WS } }), BINDING, NOW))
      .toEqual({ ok: false, reason: 'wrong-host' });
  });

  it.each(['permission', 'question'] as const)('refuses a %s answer once the workspace was remapped since the prompt', kind => {
    const remapped = { ...BINDING, nativeWorkspaceId: 'ws_0a1b2c-fix-login-redirect', generation: 2 };
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(kind), remapped, NOW)).toEqual({ ok: false, reason: 'binding-changed' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(kind), { ...BINDING, generation: 2 }, NOW))
      .toEqual({ ok: false, reason: 'binding-changed' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(kind), undefined, NOW)).toEqual({ ok: false, reason: 'unknown-workspace' });
    expect(authorizeRemoteAnswer(grant(), me, pending(kind), answer(kind), { ...BINDING, profileId: uuid(9) }, NOW))
      .toEqual({ ok: false, reason: 'unknown-workspace' });
  });

  it('refuses an answer that arrives after revocation, even for the turn owner', () => {
    expect(authorizeRemoteAnswer(grant({ revokedAt: NOW - 1 }), me, pending('question'), answer('question'), BINDING, NOW))
      .toEqual({ ok: false, reason: 'revoked' });
    expect(authorizeRemoteAnswer(grant({ expiresAt: NOW }), me, pending('permission'), answer('permission'), BINDING, NOW))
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

  const cursor = RemoteEventCursorSchema.parse({ hostId: HOST_A, profileId: PROFILE, controllerId: ME, grantEpoch: 2, bootId: uuid(77), sequence: 41 });

  it('resumes only for the cursor owner on the same profile and grant epoch', () => {
    expect(authorizeRemoteResume(grant(), me, cursor, NOW)).toEqual({ ok: true });
    expect(authorizeRemoteResume(grant(), me, { ...cursor, controllerId: OTHER }, NOW)).toEqual({ ok: false, reason: 'wrong-controller' });
    expect(authorizeRemoteResume(grant(), me, { ...cursor, profileId: uuid(9) }, NOW)).toEqual({ ok: false, reason: 'wrong-host' });
    expect(authorizeRemoteResume(grant(), me, { ...cursor, hostId: HOST_B }, NOW)).toEqual({ ok: false, reason: 'wrong-host' });
    expect(authorizeRemoteResume(grant(), me, { ...cursor, grantEpoch: 1 }, NOW)).toEqual({ ok: false, reason: 'stale-grant' });
    expect(authorizeRemoteResume(grant({ epoch: 3 }), { ...me, grantEpoch: 3 }, cursor, NOW)).toEqual({ ok: false, reason: 'stale-grant' });
    expect(authorizeRemoteResume(grant(), me, { ...cursor, sequence: -1 }, NOW)).toEqual({ ok: false, reason: 'invalid-request' });
    const { bootId: _bootId, ...unbound } = cursor;
    expect(authorizeRemoteResume(grant(), me, unbound as typeof cursor, NOW)).toEqual({ ok: false, reason: 'invalid-request' });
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
  generation: 1,
});
const TARGET = { kind: 'workspace', repositoryId: 'web', nativeWorkspaceId: BINDING.nativeWorkspaceId, bindingGeneration: 1 } as const;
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
  it('offers exactly the expected operations, each with its one capability', () => {
    const expected: Record<RemoteCapability, string[]> = {
      read: [
        'workspace.setupInfo', 'workspace.runInfo', 'previews.servers', 'workspace.stopSetup', 'workspace.stopRun',
        'checkout.list', 'checkout.read', 'workspace.get', 'workspace.list', 'workspace.access', 'workspace.share', 'workspace.reassign', 'chats.attachments', 'chats.attachment', 'chats.list', 'chats.queue', 'chats.agent', 'chats.history', 'chats.historyChanges', 'chats.titleSeeds', 'chats.summariesForFolder',
        'messages.window', 'messages.windowOlder', 'messages.search', 'git.status', 'git.changeCounts',
        'git.changeLineCounts', 'git.hasChanges', 'git.diff', 'git.show', 'git.blame', 'git.log', 'git.branches',
        'git.remoteBranches', 'git.listAllBranches', 'git.stashList', 'git.tagList', 'git.target',
      ],
      edit: ['checkout.write', 'checkout.create', 'checkout.rename', 'checkout.delete', 'checkout.upload', 'git.stage', 'git.unstage', 'git.stageHunk', 'git.unstageHunk', 'git.discard', 'git.discardHunk', 'git.restore', 'git.clean', 'workspace.rename', 'workspace.setStatus', 'workspace.archive', 'workspace.restore'],
      'create-workspace': ['workspace.create', 'workspace.createFromBranch', 'workspace.prepareCreate', 'agent.handoverApart'],
      'commit-local': [
        'git.commit', 'git.createBranch', 'git.checkoutBranch', 'git.deleteBranch', 'git.renameBranch', 'git.setTarget', 'git.stashSave',
        'git.stashPop', 'git.stashApply', 'git.stashDrop', 'git.revert', 'git.cherryPick', 'git.reset', 'git.merge',
        'git.rebase', 'git.abort', 'git.continue', 'git.tagCreate', 'git.tagDelete',
      ],
      'push-publish': ['git.fetch', 'git.push'],
      'run-agent': [
        'mcp.resolveComposed', 'mcp.gateway.status',
        'AGENT_PROMPT', 'AGENT_CANCEL', 'AGENT_STEER', 'AGENT_UNQUEUE', 'AGENT_RESUME_QUEUE', 'agent.handover', 'AGENT_NEW_SESSION', 'AGENT_LOAD_SESSION', 'AGENT_CLOSE_SESSION',
        'AGENT_SET_MODE', 'AGENT_SET_MODEL', 'AGENT_COMPACT', 'AGENT_STOP_BACKGROUND_TASK', 'AGENT_BACKGROUND_TASK_OUTPUT', 'chats.upsert', 'chats.createChild', 'chats.rename', 'chats.attach', 'chats.detach', 'chats.rewind', 'chats.undoRewind',
        'agents.list', 'AGENT_SIGN_IN', 'AGENT_SIGN_IN_LINK', 'AGENT_SIGN_IN_CANCEL', 'agents.signIn',
      ],
      terminal: ['workspace.rerunSetup', 'workspace.startRun', 'workspace.runLog', 'PTY_CREATE', 'PTY_WRITE', 'PTY_RESIZE', 'PTY_KILL', 'PTY_LIST'],
    };
    const matrix = Object.fromEntries(Object.entries(expected).flatMap(([capability, ops]) => ops.map(op => [op, capability])));
    expect({ ...REMOTE_OPERATIONS }).toEqual(matrix);
    expect(Object.keys(REMOTE_OPERATIONS)).toHaveLength(116);
    for (const capability of RemoteCapabilitySchema.options) expect(expected[capability].length).toBeGreaterThan(0);
    for (const name of [
      'agent.send', 'workspace.delete', 'settings.write', 'constructor', '__proto__', 'toString',
      'fs.listDir', 'file.tree', 'file.read', 'file.write', 'workspace.proposeBranchName', 'chats.delete', 'git.pull',
      'workspace.locate',
    ])
      expect(remoteOperationCapability(name)).toBeUndefined();
    expect(Object.isFrozen(REMOTE_OPERATIONS)).toBe(true);
  });

  it.each([
    ['git.status', { includeFirstPush: true }, { includeFirstPush: false }],
    ['git.status', { includeFirstPush: 'yes' }, {}],
    ['git.reset', { mode: 'hard', confirm: true }, { mode: 'mixed' }],
    ['git.reset', {}, { mode: 'soft' }],
    ['git.clean', {}, { paths: ['tmp.txt'] }],
    ['git.clean', { paths: [] }, { paths: ['a', 'b'] }],
    ['git.deleteBranch', { branchName: 'x', force: true }, { branchName: 'x' }],
  ] as const)('refuses %s with %j before claiming, and admits %j', async (operation, refused, admitted) => {
    expect(remoteOperationParamsAllowed(operation, refused)).toBe(false);
    expect(remoteOperationParamsAllowed(operation, admitted)).toBe(true);
    const { ledger, rows } = memoryLedger();
    const grantAll = () => grant({ repositories: { web: ['read', 'edit', 'commit-local'] } });
    expect(await accept(ledger, { input: signed({ operation }, refused), params: refused, grant: grantAll }))
      .toEqual({ action: 'reject', reason: 'invalid-request' });
    expect(rows.size).toBe(0);
    expect(await accept(ledger, { input: signed({ operation }, admitted), params: admitted, grant: grantAll }))
      .toMatchObject({ action: 'execute', target: TARGET });
  });

  it.each([
    [[]], [['']], [[1]], [[null]], [['/abs/file']], [['C:/x']], [['\\\\share\\x']], [['../x']], [['a/../../x']],
    [['a\\..\\..\\x']], [['.']], [['./']], [['./.']], [['a\u0000b']], [['ok.txt', '../escape']], [['ok.txt', 1]],
    [['ok.txt', '']], ['ok.txt'], [{ 0: 'ok.txt', length: 1 }],
  ] as const)('refuses git.clean paths %j before any claim', async paths => {
    const params = { paths };
    expect(remoteOperationParamsAllowed('git.clean', params)).toBe(false);
    const { ledger, rows, inserts } = memoryLedger();
    const grantEdit = () => grant({ repositories: { web: ['edit'] } });
    expect(await accept(ledger, { input: signed({ operation: 'git.clean' }, params), params, grant: grantEdit }))
      .toEqual({ action: 'reject', reason: 'invalid-request' });
    expect(rows.size).toBe(0);
    expect(inserts()).toBe(0);
  });

  it('admits literal repository-relative clean paths', () => {
    for (const paths of [['tmp.txt'], ['dir/sub/file.ts', 'a/./b'], ['-leading-dash'], ['a..b', '..hidden'], ['remote:notes.md']])
      expect(remoteOperationParamsAllowed('git.clean', { paths })).toBe(true);
  });

  it('admits only the soft and mixed reset modes', () => {
    for (const mode of ['soft', 'mixed']) expect(remoteOperationParamsAllowed('git.reset', { mode })).toBe(true);
    for (const mode of ['hard', 'keep', 'merge', 'HARD', 'Soft', '', undefined, null, 1, ['soft'], { soft: true }])
      expect(remoteOperationParamsAllowed('git.reset', { mode })).toBe(false);
  });

  it('refuses null params, which no engine handler accepts', async () => {
    for (const operation of ['AGENT_PROMPT', 'git.status', 'git.reset', 'git.clean', 'PTY_LIST'])
      expect(remoteOperationParamsAllowed(operation, null)).toBe(false);
    const { ledger, rows } = memoryLedger();
    expect(await accept(ledger, { input: signed({}, null), params: null })).toEqual({ action: 'reject', reason: 'invalid-request' });
    expect(rows.size).toBe(0);
  });

  it('refuses params that are not an object for any operation', () => {
    for (const params of ['x', 1, [], true, null]) expect(remoteOperationParamsAllowed('AGENT_PROMPT', params)).toBe(false);
    expect(remoteOperationParamsAllowed('AGENT_PROMPT', undefined)).toBe(true);
    expect(remoteOperationParamsAllowed('fs.listDir', { path: '/' })).toBe(false);
  });

  it('derives the capability on the host; a request cannot state its own', async () => {
    const { ledger, rows } = memoryLedger();
    // The controller asked for `read`, which `api` grants; the host still requires `run-agent`.
    expect(await accept(ledger, { input: { ...signed(), capability: 'read' } })).toEqual({ action: 'reject', reason: 'invalid-request' });
    const onApi = { ...BINDING, repositoryId: 'api' };
    expect(await accept(ledger, { binding: () => onApi })).toEqual({ action: 'reject', reason: 'capability-not-granted' });
    expect(await accept(ledger, { input: signed({ operation: 'git.status' }), params: PARAMS, binding: () => onApi })).toMatchObject({
      action: 'execute', target: { ...TARGET, repositoryId: 'api' }, capability: 'read',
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
      .toMatchObject({ action: 'execute', target: { kind: 'repository', repositoryId: 'web' }, capability: 'create-workspace' });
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

  it('accepts only the canonical lowercase spelling of every id, before any claim', async () => {
    const { ledger, rows } = memoryLedger();
    const up = (value: string) => value.toUpperCase();
    const variants: Array<Partial<RemoteOperationRequest>> = [
      { operationId: up('abcdef01-2345-4678-89ab-cdef01234567') },
      { principal: { ...me, controllerId: up('abcdef01-2345-4678-89ab-cdef0123456a') } },
      { destination: { kind: 'workspace', hostId: HOST_A, workspaceId: up('abcdef01-2345-4678-89ab-cdef0123456b') } },
    ];
    for (const change of variants) {
      const input = { ...unsigned(change), payloadDigest: sha256(canonicalRemoteOperationInput(unsigned(change), PARAMS)) };
      expect(RemoteOperationRequestSchema.safeParse(input).success).toBe(false);
      expect(await accept(ledger, { input })).toEqual({ action: 'reject', reason: 'invalid-request' });
    }
    expect(rows.size).toBe(0);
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
    const sparse = [1];
    sparse[2] = 3;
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
    target: TARGET, state: 'succeeded', recordedAt: NOW, ...change,
  });

  it('carries the claiming host run and a plain JSON outcome, and nothing else', () => {
    expect(receipt({ bootId: uuid(40), outcome: { result: { turnId: 't1', n: [1, null] } } })).toMatchObject({ bootId: uuid(40) });
    expect(receipt({ outcome: { error: { code: 'PROVIDER_FAILED', message: 'no' } } }).outcome?.error?.code).toBe('PROVIDER_FAILED');
    for (const change of [
      { bootId: 'boot-1' },
      { bootId: 'ABCDEF01-2345-4678-89AB-CDEF0123456C' },
      { operationId: 'ABCDEF01-2345-4678-89AB-CDEF01234567' },
      { outcome: { result: () => 1 } },
      { outcome: { result: 1, extra: true } },
      { outcome: { error: { code: '', message: 'x' } } },
      { outcome: { error: { code: 'E', message: 'x', stack: 's' } } },
    ]) expect(RemoteOperationReceiptSchema.safeParse({ ...receipt(), ...change }).success).toBe(false);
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
    expect(reconcileRemoteOperation(receipt({ payloadDigest: 'b'.repeat(64) }), signed(), TARGET)).toEqual({ action: 'reject', reason: 'payload-changed' });
    expect(reconcileRemoteOperation(receipt({ controllerId: OTHER }), signed(), TARGET)).toEqual({ action: 'reject', reason: 'identity-changed' });
    expect(reconcileRemoteOperation(receipt({ profileId: uuid(9) }), signed(), TARGET)).toEqual({ action: 'reject', reason: 'identity-changed' });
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

  it('records the resolved native workspace and binding generation on the receipt', async () => {
    const { ledger, rows } = memoryLedger();
    expect(await accept(ledger)).toMatchObject({ action: 'execute', target: TARGET });
    expect(rows.get(OP)?.target).toEqual(TARGET);
    expect(RemoteOperationReceiptSchema.safeParse({ ...rows.get(OP), target: undefined }).success).toBe(false);
  });

  it.each([
    ['another native worktree', { nativeWorkspaceId: 'ws_0a1b2c-fix-login-redirect', generation: 2 }],
    ['a new binding generation', { generation: 2 }],
  ] as const)('does not execute when the workspace is remapped to %s in the same repository mid-claim', async (_label, change) => {
    const { ledger, rows, hold } = memoryLedger();
    let binding: RemoteWorkspaceBinding = BINDING;
    const { release, claimed } = hold();
    const pending = accept(ledger, { binding: () => binding });
    await claimed;
    binding = { ...BINDING, ...change };
    release();
    // Both destinations are in `web`, which the grant allows.
    expect(await pending).toEqual({ action: 'reject', reason: 'binding-changed' });
    expect(rows.get(OP)?.state).toBe('failed');
  });

  it.each(['succeeded', 'failed', 'accepted', 'unknown'] as const)(
    'does not replay a %s receipt after the workspace was remapped in the same repository', async state => {
      const { ledger, rows } = memoryLedger(receipt({ state }));
      const remapped = { ...BINDING, nativeWorkspaceId: 'ws_0a1b2c-fix-login-redirect', generation: 2 };
      expect(await accept(ledger, { binding: () => remapped })).toEqual({ action: 'reject', reason: 'binding-changed' });
      expect(rows.get(OP)).toEqual(receipt({ state }));
      expect(reconcileRemoteOperation(receipt({ state }), signed(), { ...TARGET, bindingGeneration: 2 }))
        .toEqual({ action: 'reject', reason: 'binding-changed' });
    });

  it('settles a claimed receipt when the workspace moves to another repository mid-claim', async () => {
    const { ledger, rows, hold } = memoryLedger();
    let binding = BINDING;
    const { release, claimed } = hold();
    const pending = accept(ledger, { binding: () => binding });
    await claimed;
    binding = { ...BINDING, repositoryId: 'api' };
    release();
    expect(await pending).toEqual({ action: 'reject', reason: 'capability-not-granted' });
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
      .toMatchObject({ action: 'execute', target: TARGET });
    expect(rows.size).toBe(0);
    expect(ledgerB.rows.get(OP)?.hostId).toBe(HOST_B);
  });
});

describe('remote operation status lookup', () => {
  const receipt = (change: Partial<RemoteOperationReceipt> = {}): RemoteOperationReceipt => RemoteOperationReceiptSchema.parse({
    operationId: OP, controllerId: ME, hostId: HOST_A, profileId: PROFILE, payloadDigest: signed().payloadDigest,
    target: TARGET, state: 'accepted', recordedAt: NOW, ...change,
  });
  /** A reader that fails the test if anything but a read happens. */
  const reader = (row?: RemoteOperationReceipt) => {
    const reads: string[] = [];
    return {
      reads,
      receipts: {
        get(operationId: string) { reads.push(operationId); return row && row.operationId === operationId ? row : undefined; },
        claim() { throw new Error('status must never claim'); },
        settle() { throw new Error('status must never settle'); },
      },
    };
  };
  const lookup = (row: RemoteOperationReceipt | undefined, change: Partial<RemoteStatusRequest> = {}) => {
    const { receipts, reads } = reader(row);
    const result = lookupRemoteOperationStatus({
      receipts, input: signed(), params: PARAMS, authenticated: me,
      grant: () => grant(), binding: id => (id === WS ? BINDING : undefined), digest: sha256, now: () => NOW,
      ...change,
    });
    return { result, reads };
  };

  it('reports every receipt state by reading only, with the stored outcome for a settled one', async () => {
    expect(await lookup(undefined).result).toEqual({ ok: true, status: { state: 'unconfirmed', operationId: (signed() as { operationId: string }).operationId }, target: TARGET, capability: 'run-agent' });
    expect(await lookup(receipt()).result).toMatchObject({ ok: true, status: { state: 'accepted' } });
    expect(await lookup(receipt({ state: 'unknown' })).result).toMatchObject({ ok: true, status: { state: 'unknown' } });
    expect(await lookup(receipt({ state: 'succeeded', outcome: { result: { turnId: 't1' } } })).result)
      .toMatchObject({ ok: true, status: { state: 'succeeded', outcome: { result: { turnId: 't1' } } } });
    const error = { code: 'host-operation-failed', message: 'The host could not finish this.' };
    expect(await lookup(receipt({ state: 'failed', outcome: { error } })).result)
      .toMatchObject({ ok: true, status: { state: 'failed', outcome: { error } } });
  });

  it("refuses to reveal another controller's receipt, or one taken for different params or another binding", async () => {
    expect(await lookup(receipt({ controllerId: OTHER })).result).toEqual({ ok: false, reason: 'identity-changed' });
    expect(await lookup(receipt({ profileId: uuid(9) })).result).toEqual({ ok: false, reason: 'identity-changed' });
    expect(await lookup(receipt({ payloadDigest: 'f'.repeat(64) })).result).toEqual({ ok: false, reason: 'payload-changed' });
    expect(await lookup(receipt({ target: { ...TARGET, bindingGeneration: 2 } })).result).toEqual({ ok: false, reason: 'binding-changed' });
    expect(await lookup(receipt({ target: { kind: 'repository', repositoryId: 'web' } })).result).toEqual({ ok: false, reason: 'binding-changed' });
  });

  it('recomputes the digest from the params, so a renamed operation or edited params cannot read an outcome', async () => {
    const settled = receipt({ state: 'succeeded', outcome: { result: 'secret' } });
    // Same digest claimed, different operation: the recomputed digest no longer matches.
    expect(await lookup(settled, { input: { ...signed(), operation: 'git.status' } }).result).toEqual({ ok: false, reason: 'payload-changed' });
    expect(await lookup(settled, { params: { ...PARAMS, prompt: 'other' } }).result).toEqual({ ok: false, reason: 'payload-changed' });
  });

  it("authorizes the original operation's capability and the current grant and binding before reading", async () => {
    const settled = receipt({ state: 'succeeded', outcome: { result: 'secret' } });
    const cases: Array<[Partial<RemoteStatusRequest>, string]> = [
      [{ grant: () => undefined }, 'revoked'],
      [{ grant: () => grant({ repositories: { web: ['read'] } }) }, 'capability-not-granted'],
      [{ grant: () => grant({ expiresAt: NOW }) }, 'expired'],
      [{ grant: () => grant({ epoch: 3 }) }, 'stale-grant'],
      [{ binding: () => undefined }, 'unknown-workspace'],
      [{ authenticated: { ...me, controllerId: OTHER } }, 'identity-changed'],
      [{ input: { ...signed(), operation: 'fs.listDir' } }, 'unknown-operation'],
      [{ input: { nope: true } }, 'invalid-request'],
    ];
    for (const [change, reason] of cases) {
      const { result, reads } = lookup(settled, change);
      expect(await result, reason).toEqual({ ok: false, reason });
      expect(reads, reason).toEqual([]);
    }
  });

  it('encodes signed payloads as sorted-key JSON and refuses values that are not plain JSON', () => {
    expect(canonicalRemoteJson({ b: 1, a: [true, null, { d: 'x', c: 2 }] })).toBe('{"a":[true,null,{"c":2,"d":"x"}],"b":1}');
    expect(canonicalRemoteJson(undefined)).toBe('null');
    expect(() => canonicalRemoteJson({ when: new Date(0) })).toThrow(/canonical/);
  });
});
