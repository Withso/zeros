import { describe, expect, it } from 'vitest';
import {
  RemoteGithubIntentSchema, RemoteGithubProjectSchema, RemoteGithubReplySchema, RemoteGithubRequestSchema, RemoteGithubStandingSchema, RemotePullRequestSchema, remotePullRequestText, remoteGithubIntent, remoteGithubSigned,
  type RemoteGithubIntent,
} from '../remote-github';

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const deviceKey = 'D'.repeat(43), signature = 's'.repeat(86);
const intent: RemoteGithubIntent = { format: 1, hostId: uuid(1), profileId: uuid(2), operationId: uuid(3), use: 'push', project: 'withso/zeros', at: 1 };
const asked = { hostId: uuid(1), profileId: uuid(2), operationId: uuid(3), use: 'push' as const, project: 'withso/zeros', deviceKey };
const signed = (value: unknown = intent) => ({ payload: JSON.stringify(value), deviceKey, signature });

describe('asking for GitHub access', () => {
  it('reads an intent only for exactly what was asked', () => {
    expect(remoteGithubIntent(signed(), asked)).toEqual(intent);
  });

  it.each<[string, object]>([
    ['another host', { hostId: uuid(9) }], ['another profile', { profileId: uuid(9) }], ['another operation', { operationId: uuid(9) }],
    ['a fetch', { use: 'fetch' }], ['another repository', { project: 'withso/other' }], ['a field this format does not have', { branch: 'main' }],
    ['a newer format', { format: 2 }],
  ])('refuses one for %s', (_, change) => {
    expect(remoteGithubIntent(signed({ ...intent, ...change }), asked)).toBeNull();
  });

  it('refuses another device and text that is not JSON', () => {
    expect(remoteGithubIntent({ ...signed(), deviceKey: 'E'.repeat(43) }, asked)).toBeNull();
    expect(remoteGithubIntent({ ...signed(), payload: '{"format":1' }, asked)).toBeNull();
  });

  it.each(['zeros', '/zeros', 'withso/', 'withso/..', 'withso/zeros.git', 'withso/zeros.', 'withso/a/b', '-withso/zeros', 'withso/ze ros', 'withso/zeros\n'])('refuses %j as a repository', project => {
    expect(RemoteGithubProjectSchema.safeParse(project).success).toBe(false);
  });

  it.each(['withso/.github', 'octo_acme/zeros', 'withso/_private', 'withso/zeros.js'])('takes %j', project => {
    expect(RemoteGithubProjectSchema.safeParse(project).success).toBe(true);
  });

  it('names no branch, commit, workspace or path', () => {
    expect(Object.keys(RemoteGithubIntentSchema.shape).sort()).toEqual(['at', 'format', 'hostId', 'operationId', 'profileId', 'project', 'pullRequest', 'use']);
    expect(RemoteGithubRequestSchema.safeParse({ format: 1, hostId: uuid(1), profileId: uuid(2), intent: signed() }).success).toBe(true);
    expect(RemoteGithubRequestSchema.safeParse({ format: 1, hostId: uuid(1), profileId: uuid(2), intent: signed(), workspaceId: uuid(4) }).success).toBe(false);
  });

  it('signs a device and a host under different contexts', () => {
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    expect(text(remoteGithubSigned('intent', '{}'))).toBe('zeros.remote.github.v1/intent\0{}');
    expect(text(remoteGithubSigned('request', '{}'))).not.toBe(text(remoteGithubSigned('intent', '{}')));
  });

  it('keeps a press, a standing permission and what a host asks for apart, by the text that is signed', () => {
    const contexts = (['intent', 'request', 'standing', 'use'] as const).map(kind => new TextDecoder().decode(remoteGithubSigned(kind, '{}')));
    expect(new Set(contexts).size).toBe(4);
    const { operationId, use, ...rest } = intent;
    expect(RemoteGithubStandingSchema.safeParse(rest).success).toBe(true);
    for (const wrong of [intent, { ...rest, use }, { ...rest, operationId }, { ...rest, project: 'withso' }, { ...rest, format: 2 }]) expect(RemoteGithubStandingSchema.safeParse(wrong).success).toBe(false);
    expect(RemoteGithubIntentSchema.safeParse(rest).success).toBe(false);
  });

  it('answers with a short token or a reason, never both', () => {
    const token = 'ghu_' + 'a'.repeat(36);
    expect(RemoteGithubReplySchema.safeParse({ state: 'token', token, expiresInMs: 600_000 }).success).toBe(true);
    expect(RemoteGithubReplySchema.safeParse({ state: 'token', token, expiresInMs: 600_001 }).success).toBe(false);
    expect(RemoteGithubReplySchema.safeParse({ state: 'token', token: token + '\r\nX: 1', expiresInMs: 1 }).success).toBe(false);
    expect(RemoteGithubReplySchema.safeParse({ state: 'refused', reason: 'repository-refused', token }).success).toBe(false);
    expect(RemoteGithubReplySchema.safeParse({ state: 'refused', reason: 'github-unavailable' }).success).toBe(false);
  });

  it('signs a digest for a pull request, and only for one', () => {
    const pullRequest = 'p'.repeat(43);
    const own = { ...intent, use: 'pull-request' as const, pullRequest };
    expect(remoteGithubIntent(signed(own), { ...asked, use: 'pull-request', pullRequest })).toEqual(own);
    expect(remoteGithubIntent(signed(own), { ...asked, use: 'pull-request', pullRequest: 'q'.repeat(43) })).toBeNull();
    for (const bad of [{ ...intent, pullRequest }, { ...intent, use: 'pull-request' }]) expect(RemoteGithubIntentSchema.safeParse(bad).success).toBe(false);
  });

  it('takes a pull request from any branch that Git takes, with one line as its title', () => {
    const pull = { head: `zeros/${uuid(4)}`, base: 'release/1.2', title: 'Fix the login', body: '', draft: true };
    expect(RemotePullRequestSchema.safeParse(pull).success).toBe(true);
    expect(RemotePullRequestSchema.safeParse({ ...pull, head: 'ada/fix-the-login' }).success).toBe(true);
    for (const change of [{ head: '../main' }, { head: 'a b' }, { head: 'a\u202eb' }, { head: 'x.lock' }, { head: '' }, { base: '../main' }, { base: '-x' }, { base: 'a b' }, { title: '' }, { title: 'a\nb' }, { title: ' a' }, { body: 'b'.repeat(8_001) }, { title: 'a\u202eb' }, { body: 'a\u2066b' }, { labels: [] }])
      expect(RemotePullRequestSchema.safeParse({ ...pull, ...change }).success).toBe(false);
    // Whatever order its fields came in.
    expect(remotePullRequestText(Object.fromEntries(Object.entries(pull).reverse()) as never)).toBe(remotePullRequestText(pull));
  });
});
