import { describe, expect, it } from 'vitest';
import {
  acceptedSessionCapabilities, authorizeRemoteAgent, REMOTE_AGENT_CAPABILITIES, REMOTE_AGENT_UPDATE_MAX_BYTES, REMOTE_RELAY_RECOVERY_PASS_READ, REMOTE_SESSION_CAPABILITIES_READ,
  RemoteSessionCapabilitiesParamsSchema, RemoteSessionCapabilitiesResultSchema,
  RemoteMessageSearchResultSchema, answersRemoteSearch, answersRemoteHistory, remoteHistoryResults,
  RemoteAgentPathSchema, RemoteAgentRowSchema, RemoteAgentsListParamsSchema, RemoteAgentsListResultSchema,
  RemoteAgentUpdateSchema, RemoteOptionAnswerSchema, RemotePermissionOptionsSchema, RemoteToolKindSchema,
  remoteDecisionOption, remoteRepositoriesWith, remoteStopReasonFor, remoteUpdateText,
  type RemoteAgentRow, type RemotePermissionOption,
  RemoteAgentLinkProviderSchema, RemoteAgentSignInLinkResultSchema, RemoteAgentSignInStateSchema,
  RemoteAgentChoiceSchema, RemoteAgentModelSchema, RemoteAgentSetModeResultSchema, RemoteAgentSetModelResultSchema,
} from '../remote-agents';
import { REMOTE_DEVICE_KEY_VERSIONS, REMOTE_EMPTY_GRANT_VERSION, REMOTE_STRUCTURED_REFUSALS_VERSION } from '../remote-pairing';
import { remoteOperationCapability, RemoteGrantSchema, type RemoteGrant, type RemotePrincipal } from '../remote-host';

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const NOW = 1_800_000_000_000;
const me: RemotePrincipal = { hostId: uuid(1), profileId: uuid(2), controllerId: uuid(3), grantEpoch: 2 };
const grant = (change: Partial<RemoteGrant> = {}): RemoteGrant => RemoteGrantSchema.parse({
  hostId: me.hostId, profileId: me.profileId, controllerId: me.controllerId, epoch: 2, issuedAt: NOW - 1000,
  repositories: { web: ['read', 'edit', 'run-agent', 'terminal'], api: ['read', 'run-agent'] },
  ...change,
});

const row = (change: Partial<RemoteAgentRow> = {}): RemoteAgentRow => ({
  provider: 'codex',
  installed: { version: '0.175.0', supported: true },
  runtime: { source: 'packaged', version: '0.175.0', supported: true },
  signIn: 'signed-in', allowed: true, unavailable: [],
  ...change,
});

describe('session capabilities', () => {
  it('accepts only what was both announced and implemented, never a version', () => {
    expect(acceptedSessionCapabilities(['agent-sessions'], ['agent-sessions'])).toEqual(['agent-sessions']);
    expect(acceptedSessionCapabilities(['later-thing', 'agent-sessions', 'agent-sessions'], ['agent-sessions'])).toEqual(['agent-sessions']);
    expect(acceptedSessionCapabilities(['later-thing'], ['agent-sessions'])).toEqual([]);
    expect(acceptedSessionCapabilities(['agent-sessions'], [])).toEqual([]);
    // No device-key version stands for agent sessions.
    expect(REMOTE_DEVICE_KEY_VERSIONS).toEqual([2, REMOTE_STRUCTURED_REFUSALS_VERSION, REMOTE_EMPTY_GRANT_VERSION]);
  });

  it('bounds what may be announced and answered', () => {
    const params = RemoteSessionCapabilitiesParamsSchema;
    expect(params.safeParse({ announce: ['agent-sessions', 'later-thing'] }).success).toBe(true);
    for (const announce of [[], ['Agent'], ['a'.repeat(33)], Array(9).fill('x'), [4]])
      expect(params.safeParse({ announce }).success, JSON.stringify(announce)).toBe(false);
    expect(params.safeParse({ announce: ['agent-sessions'], extra: 1 }).success).toBe(false);
    expect(RemoteSessionCapabilitiesResultSchema.safeParse({ accepted: ['later-thing'] }).success).toBe(false);
    expect(RemoteSessionCapabilitiesResultSchema.safeParse({ accepted: ['agent-sessions', 'relay-recovery'] }).success).toBe(true);
    expect(REMOTE_RELAY_RECOVERY_PASS_READ).toBe('relay.recoveryPass');
    expect(REMOTE_SESSION_CAPABILITIES_READ).toBe('session.capabilities');
    expect(remoteOperationCapability(REMOTE_SESSION_CAPABILITIES_READ)).toBeUndefined();
  });

  it('registers agents.list under Run agent', () => {
    expect(remoteOperationCapability('agents.list')).toBe('run-agent');
  });
});

it('matches chat metadata to the exact workspace and requested rows within the encoded budget', () => {
  const workspaceId = uuid(8), chatId = uuid(9);
  const seed = { chatId, seq: 1, prompt: 'first', answered: false };
  const result = { workspaceId, bindingGeneration: 1, seeds: [seed] };
  const schema = remoteHistoryResults['chats.titleSeeds'];
  expect(schema.parse(result)).toEqual(result);
  expect(answersRemoteHistory(result, workspaceId, { chatIds: [chatId] })).toBe(true);
  expect(answersRemoteHistory(result, workspaceId, { chatIds: [uuid(10)] })).toBe(false);
  expect(answersRemoteHistory({ ...result, seeds: [seed, seed] }, workspaceId, { chatIds: [chatId] })).toBe(false);
  for (const extra of [{ path: '/native' }, { seq: 0 }, { prompt: '\u0001'.repeat(50_000) }])
    expect(schema.safeParse({ ...result, seeds: [{ ...seed, ...extra }] }).success).toBe(false);
});

it('bounds search results on the wire and identifies each hit by chat and sequence', () => {
  const workspaceId = uuid(8);
  const hit = { chatId: uuid(9), seq: 2, recordedAt: NOW, text: 'match' };
  const result = { workspaceId, bindingGeneration: 1, hits: [hit], incomplete: false, truncated: false };
  expect(RemoteMessageSearchResultSchema.parse(result)).toEqual(result);
  const sender = { accountId: null, controllerId: uuid(8), operationId: uuid(9), name: null };
  for (const who of [sender, null]) expect(RemoteMessageSearchResultSchema.safeParse({ ...result, hits: [{ ...hit, sender: who }] }).success).toBe(true);
  expect(RemoteMessageSearchResultSchema.safeParse({ ...result, hits: [{ ...hit, sender: { ...sender, email: "a@b.c" } }] }).success).toBe(false);
  expect(answersRemoteSearch(result, workspaceId, 1)).toBe(true);
  expect(answersRemoteSearch(result, uuid(10), 1)).toBe(false);
  expect(answersRemoteSearch({ ...result, hits: [hit, hit] }, workspaceId)).toBe(false);
  const two = { ...result, hits: [hit, { ...hit, chatId: uuid(11) }] };
  expect(answersRemoteSearch(two, workspaceId)).toBe(true);
  expect(answersRemoteSearch(two, workspaceId, 1)).toBe(false);
  for (const invalid of [{ text: '界'.repeat(90_000) }, { text: '\n'.repeat(140_000) }, { seq: 0 }, { path: '/local' }])
    expect(RemoteMessageSearchResultSchema.safeParse({ ...result, hits: [{ ...hit, ...invalid }] }).success).toBe(false);
});

describe('real provider session authority', () => {
  it('needs Run agent, Read, Edit and Terminal in the repository', () => {
    expect(REMOTE_AGENT_CAPABILITIES).toEqual(['run-agent', 'read', 'edit', 'terminal']);
    expect(authorizeRemoteAgent(grant(), me, 'web', NOW)).toEqual({ ok: true });
    expect(authorizeRemoteAgent(grant(), me, 'api', NOW)).toEqual({ ok: false, reason: 'capability-not-granted' });
    expect(authorizeRemoteAgent(grant(), me, 'docs', NOW)).toEqual({ ok: false, reason: 'repository-not-granted' });
    for (const missing of REMOTE_AGENT_CAPABILITIES) {
      const held = REMOTE_AGENT_CAPABILITIES.filter(capability => capability !== missing);
      expect(authorizeRemoteAgent(grant({ repositories: { web: [...held] } }), me, 'web', NOW))
        .toEqual({ ok: false, reason: 'capability-not-granted' });
    }
    expect(authorizeRemoteAgent(grant({ revokedAt: NOW - 1 }), me, 'web', NOW)).toEqual({ ok: false, reason: 'revoked' });
    expect(authorizeRemoteAgent(grant(), { ...me, grantEpoch: 1 }, 'web', NOW)).toEqual({ ok: false, reason: 'stale-grant' });
  });

  it('lists the repositories that hold every capability, and none once the grant lapses', () => {
    expect(remoteRepositoriesWith(grant(), me, REMOTE_AGENT_CAPABILITIES, NOW)).toEqual(['web']);
    expect(remoteRepositoriesWith(grant(), me, ['run-agent'], NOW)).toEqual(['web', 'api']);
    expect(remoteRepositoriesWith(grant({ expiresAt: NOW }), me, ['run-agent'], NOW)).toEqual([]);
    expect(remoteRepositoriesWith(undefined, me, ['run-agent'], NOW)).toEqual([]);
  });
});

describe('agents.list', () => {
  it('accepts a bounded report of each provider once', () => {
    const report = {
      checkedAt: NOW,
      agents: [
        row({ models: [{ id: 'gpt-5.4-mini', name: 'GPT-5.4 mini', efforts: ['low', 'high'] }],
          permissionModes: [{ id: 'default', name: 'Ask each time' }, { id: 'plan', name: 'Plan' }] }),
        row({ provider: 'claude', installed: null, runtime: null, signIn: 'unavailable', unavailable: ['untrusted-location'] }),
        row({ provider: 'cursor', actsWithoutAsking: false, unavailable: ['needs-opt-in'], runtime: { source: 'bundled', version: null, supported: true } }),
        row({ provider: 'antigravity', installed: null, runtime: null, signIn: 'unavailable', unavailable: ['not-installed'] }),
        row({ provider: 'opencode', runtime: { source: 'managed', version: '2.4.4', supported: true }, repinnedAt: NOW - 5, models: [{ id: 'anthropic/claude-haiku', name: 'Haiku' }] }),
      ],
    };
    expect(RemoteAgentsListResultSchema.parse(report)).toEqual(report);
    expect(RemoteAgentsListParamsSchema.parse({})).toEqual({});
    expect(RemoteAgentsListParamsSchema.safeParse({ provider: 'codex' }).success).toBe(false);
  });

  it('refuses host detail, duplicates and malformed rows', () => {
    for (const extra of [{ executable: '/home/user/.local/bin/codex' }, { sha256: 'a'.repeat(64) }, { email: 'a@b.example' }])
      expect(RemoteAgentRowSchema.safeParse({ ...row(), ...extra }).success).toBe(false);
    expect(RemoteAgentsListResultSchema.safeParse({ checkedAt: NOW, agents: [row(), row()] }).success).toBe(false);
    expect(RemoteAgentRowSchema.safeParse(row({ actsWithoutAsking: true })).success).toBe(false);
    for (const version of ['v1.2', '1', '1.2.3.4', '1.2.3-', '1.2.3 beta', '1.2.3-' + 'a'.repeat(65)])
      expect(RemoteAgentRowSchema.safeParse(row({ installed: { version, supported: true } })).success, version).toBe(false);
    for (const version of ['1.5', '0.176.0-alpha.2', '2025.11.06-8fe8a63', '2.1.341+build_7'])
      expect(RemoteAgentRowSchema.safeParse(row({ installed: { version, supported: true } })).success, version).toBe(true);
    expect(RemoteAgentRowSchema.safeParse(row({ unavailable: ['changed', 'changed'] })).success).toBe(false);
    expect(RemoteAgentRowSchema.safeParse(row({ models: [{ id: 'has space', name: 'x' }] })).success).toBe(false);
    expect(RemoteAgentRowSchema.safeParse(row({ permissionModes: [{ id: '1plan', name: 'x' }] })).success).toBe(false);
  });
});

describe('link sign-ins', () => {
  const link = { provider: 'codex', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234' };
  it("carries only each provider's own address and a code of its shape", () => {
    expect(RemoteAgentLinkProviderSchema.options).toEqual(['codex', 'cursor']);
    expect(RemoteAgentSignInStateSchema.safeParse({ state: 'waiting', expiresAt: 1, link }).success).toBe(true);
    for (const bad of [
      { ...link, url: 'https://auth.openai.com/codex/device?next=https://example.invalid' },
      { ...link, url: 'http://auth.openai.com/codex/device' },
      { ...link, provider: 'claude' },
      { ...link, code: 'abcd-1234' },
      { ...link, code: 'AB' },
      { ...link, extra: true },
    ]) expect(RemoteAgentSignInStateSchema.safeParse({ state: 'waiting', expiresAt: 1, link: bad }).success, JSON.stringify(bad)).toBe(false);
  });

  it("carries Cursor's own login address, whose challenge and id are its secret, and no code", () => {
    const url = `https://cursor.com/loginDeepControl?challenge=${'A'.repeat(42)}_&uuid=0000000a-0000-4000-8000-00000000000b&mode=login&redirectTarget=sdk`;
    const cursor = { provider: 'cursor', url };
    expect(RemoteAgentSignInStateSchema.safeParse({ state: 'waiting', expiresAt: 1, link: cursor }).success).toBe(true);
    for (const bad of [
      { ...cursor, url: url.replace('https://', 'http://') },
      { ...cursor, url: url.replace('cursor.com', 'cursor.com.example.invalid') },
      { ...cursor, url: url.replace('loginDeepControl', 'login') },
      { ...cursor, url: url.replace('A_', 'A') },
      { ...cursor, url: url.replace('0000000a', '0000000A') },
      { ...cursor, url: url.replace('&mode=login', '') },
      { ...cursor, url: `${url}&next=https://example.invalid` },
      { ...cursor, url: url.replace('redirectTarget=sdk', 'redirectTarget=cli') },
      { ...cursor, code: 'ABCD-1234' },
      { ...cursor, provider: 'codex' },
    ]) expect(RemoteAgentSignInStateSchema.safeParse({ state: 'waiting', expiresAt: 1, link: bad }).success, JSON.stringify(bad)).toBe(false);
  });

  it('names a sign-in by a lowercase id, and ends with an outcome or none', () => {
    const id = '0000000a-0000-4000-8000-00000000000b';
    expect(RemoteAgentSignInLinkResultSchema.safeParse({ signInId: id, expiresAt: 1 }).success).toBe(true);
    expect(RemoteAgentSignInLinkResultSchema.safeParse({ signInId: id.toUpperCase(), expiresAt: 1 }).success).toBe(false);
    for (const state of [{ state: 'starting', expiresAt: 1 }, { state: 'checking' }, { state: 'ended', outcome: null }, { state: 'ended', outcome: 'device-code-unavailable' }])
      expect(RemoteAgentSignInStateSchema.safeParse(state).success, JSON.stringify(state)).toBe(true);
    for (const state of [{ state: 'ended' }, { state: 'checking', link }, { state: 'starting', expiresAt: 1, link }])
      expect(RemoteAgentSignInStateSchema.safeParse(state).success, JSON.stringify(state)).toBe(false);
  });
});

describe('chat modes and models', () => {
  it('names a choice as saved for the next turn, and a model by its provider id', () => {
    expect(RemoteAgentSetModeResultSchema.parse({ modeId: 'plan', appliesTo: 'next-turn' })).toEqual({ modeId: 'plan', appliesTo: 'next-turn' });
    expect(RemoteAgentSetModelResultSchema.parse({ modelId: null, appliesTo: 'next-turn' })).toEqual({ modelId: null, appliesTo: 'next-turn' });
    expect(RemoteAgentSetModelResultSchema.parse({ modelId: 'claude-opus-5[1m]', appliesTo: 'next-turn' }).modelId).toBe('claude-opus-5[1m]');
    for (const bad of [{ modeId: 'plan' }, { modeId: 'plan', appliesTo: 'now' }, { modeId: '1x', appliesTo: 'next-turn' }])
      expect(RemoteAgentSetModeResultSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(RemoteAgentSetModelResultSchema.safeParse({ modelId: 'has space', appliesTo: 'next-turn' }).success).toBe(false);
    expect(RemoteAgentModelSchema.safeParse({ id: 'claude-opus', name: 'Opus', efforts: ['low', 'high'] }).success).toBe(true);
    expect(RemoteAgentModelSchema.safeParse({ id: 'claude-opus', name: '' }).success).toBe(false);
  });

  it('names how hard and how fast a model works, and reads a host that names neither', () => {
    const model = { id: 'gpt-a', name: 'A', efforts: ['low', 'high'] }, choice = { modeId: 'plan', modelId: 'gpt-a' };
    for (const entry of [model, { id: 'gpt-a', name: 'A' }, { ...model, speeds: ['fast'] }, { ...model, speeds: ['fast', 'ultrafast'] }]) expect(RemoteAgentModelSchema.parse(entry)).toEqual(entry);
    for (const speeds of [[], ['off'], ['slow'], 'fast']) expect(RemoteAgentModelSchema.safeParse({ ...model, speeds }).success, JSON.stringify(speeds)).toBe(false);
    for (const entry of [choice, { ...choice, effort: 'high' }, { ...choice, effort: 'high', speed: 'ultrafast' }]) expect(RemoteAgentChoiceSchema.parse(entry)).toEqual(entry);
    for (const bad of [{ effort: 'very high' }, { effort: null }, { speed: 'slow' }]) expect(RemoteAgentChoiceSchema.safeParse({ ...choice, ...bad }).success, JSON.stringify(bad)).toBe(false);
    expect(RemoteAgentsListParamsSchema.parse({ models: true, speeds: true })).toEqual({ models: true, speeds: true });
    expect(RemoteAgentsListParamsSchema.safeParse({ speeds: false }).success).toBe(false);
  });
});

describe('permission options', () => {
  const options: RemotePermissionOption[] = [
    { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
    { optionId: 'never', name: 'Never', kind: 'reject_always' },
    { optionId: 'no', name: 'Deny', kind: 'reject_once' },
  ];

  it('maps an earlier allow or deny to the once-only option, never a lasting one', () => {
    expect(remoteDecisionOption(options, 'allow')).toBe('yes');
    expect(remoteDecisionOption(options, 'deny')).toBe('no');
    expect(remoteDecisionOption(options.filter(option => option.kind.endsWith('always')), 'allow')).toBeUndefined();
  });

  it('requires distinct options and answers with one id', () => {
    expect(RemotePermissionOptionsSchema.parse(options)).toEqual(options);
    expect(RemotePermissionOptionsSchema.safeParse([]).success).toBe(false);
    expect(RemotePermissionOptionsSchema.safeParse([options[1], options[1]]).success).toBe(false);
    expect(RemotePermissionOptionsSchema.safeParse([{ ...options[1], kind: 'allow_forever' }]).success).toBe(false);
    expect(RemoteOptionAnswerSchema.safeParse({ optionId: 'yes' }).success).toBe(true);
    expect(RemoteOptionAnswerSchema.safeParse({ optionId: 'yes', decision: 'allow' }).success).toBe(false);
  });
});

describe('stop reasons', () => {
  it('shows earlier sessions failed and interrupted turns as cancelled', () => {
    expect(remoteStopReasonFor('end_turn', false)).toBe('end_turn');
    expect(remoteStopReasonFor('failed', false)).toBe('cancelled');
    expect(remoteStopReasonFor('interrupted', false)).toBe('cancelled');
    expect(remoteStopReasonFor('interrupted', true)).toBe('interrupted');
  });
});

describe('agent activity', () => {
  it('accepts only workspace- or home-relative paths', () => {
    for (const path of ['src/app.ts', './README.md', '~/.gitconfig', 'a/b/c'])
      expect(RemoteAgentPathSchema.safeParse(path).success, path).toBe(true);
    for (const path of ['/home/user/repo/x', '../x', 'a/../../b', '~/../etc', 'C:/x', 'a\\b', '~/', '~', '.', '', 'a\0b'])
      expect(RemoteAgentPathSchema.safeParse(path).success, path).toBe(false);
  });

  it('accepts the bounded update subset and projects only assistant text', () => {
    const tool = {
      sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit src/app.ts', kind: 'edit', status: 'pending',
      locations: [{ path: 'src/app.ts', line: 3 }],
      content: [{ type: 'diff', path: 'src/app.ts', oldText: 'a', newText: 'b' }, { type: 'text', text: 'ok' }],
    } as const;
    expect(RemoteAgentUpdateSchema.parse(tool)).toEqual(tool);
    expect(remoteUpdateText(RemoteAgentUpdateSchema.parse(tool))).toBeNull();
    const text = RemoteAgentUpdateSchema.parse({ sessionUpdate: 'agent_message_chunk', text: 'Done.' });
    expect(remoteUpdateText(text)).toBe('Done.');
    expect(remoteUpdateText(RemoteAgentUpdateSchema.parse({ sessionUpdate: 'agent_thought_chunk', text: 'hm' }))).toBeNull();
    expect(RemoteAgentUpdateSchema.parse({ sessionUpdate: 'current_mode_update', currentModeId: 'acceptEdits' }))
      .toEqual({ sessionUpdate: 'current_mode_update', currentModeId: 'acceptEdits' });
  });

  it("carries a plan's items on its tool call and a subagent's text apart from the reply", () => {
    const plan = {
      sessionUpdate: 'tool_call', toolCallId: 'p1', title: 'Plan', kind: 'task', status: 'completed',
      todos: [{ content: 'Read the code', status: 'completed' }, { content: 'Fix it', status: 'in_progress' }],
    } as const;
    expect(RemoteAgentUpdateSchema.parse(plan)).toEqual(plan);
    expect(RemoteAgentUpdateSchema.safeParse({ ...plan, todos: [{ content: 'x', status: 'done' }] }).success).toBe(false);
    expect(RemoteAgentUpdateSchema.safeParse({ ...plan, todos: Array(65).fill({ content: 'x', status: 'pending' }) }).success).toBe(false);
    const subagent = RemoteAgentUpdateSchema.parse({ sessionUpdate: 'agent_message_chunk', parentToolId: 'task-1', text: 'Found it.' });
    // An earlier session sees only the assistant's own reply.
    expect(remoteUpdateText(subagent)).toBeNull();
  });

  it('refuses raw provider fields, host paths, unknown kinds and oversized updates', () => {
    const base = { sessionUpdate: 'tool_call_update', toolCallId: 't1' };
    expect(RemoteAgentUpdateSchema.safeParse({ ...base, rawInput: { command: 'ls' } }).success).toBe(false);
    expect(RemoteAgentUpdateSchema.safeParse({ ...base, locations: [{ path: '/etc/passwd' }] }).success).toBe(false);
    expect(RemoteAgentUpdateSchema.safeParse({ ...base, kind: 'shell' }).success).toBe(false);
    expect(RemoteAgentUpdateSchema.safeParse({ sessionUpdate: 'provider_binding_update', providerBinding: {} }).success).toBe(false);
    expect(RemoteToolKindSchema.options).toContain('execute');
    const big = 'x'.repeat(60_000);
    const diff = { type: 'diff', path: 'a', oldText: big, newText: big };
    expect(RemoteAgentUpdateSchema.safeParse({ ...base, content: [diff] }).success).toBe(false);
    expect(JSON.stringify({ ...base, content: [diff] }).length).toBeGreaterThan(REMOTE_AGENT_UPDATE_MAX_BYTES);
    expect(RemoteAgentUpdateSchema.safeParse({ ...base, content: [{ ...diff, oldText: undefined }] }).success).toBe(true);
  });
});
