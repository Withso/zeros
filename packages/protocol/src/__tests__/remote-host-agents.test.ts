import { describe, expect, it } from 'vitest';
import {
  acceptRemoteOperation, authorizeRemoteHost, canonicalRemoteOperationInput, remoteHostOperationPermission, remoteOperationCapability, remoteOperationDestination,
  type RemoteGrant, type RemoteOperationLedger,
} from '../remote-host';
import { HOST_AGENT_CHANGES, HOST_AGENT_READS, HostAgentsListSchema } from '../remote-host-agents';
import { OperationCatalogSchema } from '../remote-operation-catalog';

const id = (last: number) => `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${last}`;
const principal = { hostId: id(1), profileId: id(2), controllerId: id(3), grantEpoch: 1 };
const everything: RemoteGrant = {
  hostId: id(1), profileId: id(2), controllerId: id(3), epoch: 1, issuedAt: 0,
  repositories: { web: ['read', 'edit', 'create-workspace', 'commit-local', 'push-publish', 'run-agent', 'terminal'] },
  preparation: { sources: ['https://git.example/web'], capabilities: ['read'] },
};
const names = [...Object.keys(HOST_AGENT_CHANGES), ...Object.keys(HOST_AGENT_READS)];

describe('agents on the computer itself', () => {
  it('needs a permission of its own, which no grant on a repository and no right to bring one gives', () => {
    for (const name of names) {
      expect(remoteHostOperationPermission(name)).toBe('manage-agents');
      expect(remoteOperationCapability(name)).toBeUndefined();
      expect(remoteOperationDestination(name)).toBe('host');
    }
    expect(authorizeRemoteHost(everything, principal, 'manage-agents', 1)).toEqual({ ok: false, reason: 'capability-not-granted' });
    expect(authorizeRemoteHost({ ...everything, manageAgents: true }, principal, 'manage-agents', 1)).toEqual({ ok: true });
    expect(authorizeRemoteHost({ ...everything, manageAgents: true, revokedAt: 1 }, principal, 'manage-agents', 1)).toEqual({ ok: false, reason: 'revoked' });
    const { preparation: _, ...agentsOnly } = everything;
    expect(authorizeRemoteHost({ ...agentsOnly, manageAgents: true }, principal, 'prepare-repository', 1)).toEqual({ ok: false, reason: 'capability-not-granted' });
  });

  it('is accepted only on the host, and only while the permission stands', async () => {
    const operation = 'hostAgents.allow', params = { provider: 'codex', allowed: false }, claimed: string[] = [];
    const ask = async (grant: RemoteGrant, destination: object = { kind: 'host', hostId: id(1) }) => {
      const base = { operationId: id(4), principal, destination: destination as never, operation };
      const ledger: RemoteOperationLedger = { claim: receipt => { claimed.push(receipt.operationId); return undefined; }, settle: () => {} };
      return acceptRemoteOperation({
        input: { ...base, payloadDigest: 'a'.repeat(64) }, params, authenticated: principal, grant: () => grant, binding: () => undefined, now: () => 1, ledger,
        digest: text => (text === canonicalRemoteOperationInput(base, params) ? 'a' : 'b').repeat(64),
      });
    };
    expect(await ask(everything)).toEqual({ action: 'reject', reason: 'capability-not-granted' });
    expect(await ask({ ...everything, manageAgents: true }, { kind: 'repository', hostId: id(1), repositoryId: 'web' })).toEqual({ action: 'reject', reason: 'invalid-request' });
    expect(claimed).toEqual([]);
    expect(await ask({ ...everything, manageAgents: true })).toMatchObject({ action: 'execute', capability: 'manage-agents', target: { kind: 'host' } });
  });

  it('has names an app from before it can read in a computer\'s list of operations', () => {
    expect(OperationCatalogSchema.safeParse({ operations: names.map(operation => ({ operation, revision: 1, state: 'available' })) }).success).toBe(true);
  });

  it('takes a command that is one line, with nothing in it that nobody sees', () => {
    const takes = (command: string) => HostAgentsListSchema.safeParse({ agents: [], checkedAt: 1, command }).success;
    for (const command of ['zeros', '~/.local-zeros-alpha/install/zeros', "'/home/it is/zeros'", "& 'C:\\Users\\Łukasz O''Brien 測試\\zeros'"]) expect(takes(command), command).toBe(true);
    for (const command of ['', 'zeros\n', 'a\rzeros', '\u202ezeros', 'z\u200beros', 'z'.repeat(4_097)]) expect(takes(command), JSON.stringify(command)).toBe(false);
  });

  it('says that another device signs in, and carries nothing of it', () => {
    const row = { provider: 'codex', installed: null, runtime: null, signIn: 'signed-out', allowed: true, unavailable: ['signed-out'], offered: true, ways: ['link', 'terminal'] };
    const list = (signingIn?: object) => HostAgentsListSchema.safeParse({ agents: [{ ...row, ...(signingIn && { signingIn }) }], checkedAt: 1 }).success;
    expect(list()).toBe(true);
    expect(list({ by: 'another-device' })).toBe(true);
    expect(list({ by: 'this-device', signInId: id(5) })).toBe(true);
    for (const extra of [{ signInId: id(5) }, { terminalId: id(5) }, { code: 'ABCD-EFGH' }, { url: 'https://example.test' }]) expect(list({ by: 'another-device', ...extra })).toBe(false);
  });
});
