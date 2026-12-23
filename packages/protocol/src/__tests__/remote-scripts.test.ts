import { expect, it } from 'vitest';
import { OperationCatalogSchema, REMOTE_BASE_OPERATIONS } from '../remote-operation-catalog';
import { REMOTE_SCRIPT_READS as reads, REMOTE_SCRIPT_CHANGES as changes, RemoteScriptLogSchema } from '../remote-scripts';

const operationId = '00000000-0000-4000-8000-000000000001';
const actionId = 'serve';

it('names host actions only, with no shell, path, actor, session or launch posture from the caller', () => {
  for (const [name, params] of [['workspace.rerunSetup', {}], ['workspace.startRun', { actionId }]] as const) {
    const start = changes[name];
    expect(start.params.parse(params)).toEqual(params);
    for (const extra of [{ command: 'run' }, { repoRoot: '/' }, { sessionId: 'other' }, { operationId },
      { env: {} }, { shell: 'full' }, { controllerId: operationId }])
      expect(start.params.safeParse({ ...params, ...extra }).success).toBe(false);
    expect(start.result.parse({ alreadyRunning: false, operationId })).toEqual({ alreadyRunning: false, operationId });
    expect(start.result.parse({ alreadyRunning: true })).toEqual({ alreadyRunning: true });
    expect(start.result.safeParse({ alreadyRunning: true, operationId }).success).toBe(false);
  }
  for (const [name, params] of [['workspace.stopSetup', {}], ['workspace.stopRun', { actionId }]] as const) {
    expect(changes[name].params.safeParse(params).success).toBe(false);
    expect(changes[name].params.parse({ ...params, operationId })).toEqual({ ...params, operationId });
  }
});

it('binds a log cursor to the exact start receipt and advances by sanitized UTF-8 bytes', () => {
  const read = reads['workspace.runLog'];
  const setup = reads['workspace.setupInfo'];
  expect(read.params.parse({ actionId, operationId, cursor: 2 })).toEqual({ actionId, operationId, cursor: 2 });
  expect(read.params.safeParse({ actionId, cursor: 2 }).success).toBe(false);
  expect(setup.params.parse({ statusOnly: true })).toEqual({ statusOnly: true });
  expect(setup.params.safeParse({ cursor: 2 }).success).toBe(false);
  expect(setup.params.safeParse({ operationId, cursor: 0 }).success).toBe(true);
  const page = { operationId, cursor: 2, nextCursor: 6, truncated: true, more: false, log: '🚀' };
  expect(RemoteScriptLogSchema.parse(page)).toEqual(page);
  const info = { hasCommand: true, latest: { operationId, mayStop: true, state: 'running' }, output: page };
  expect(setup.result.parse(info)).toEqual(info);
  expect(setup.result.safeParse({ ...info, latest: null }).success).toBe(false);
  expect(setup.result.safeParse({ ...info, output: { ...page, operationId: '00000000-0000-4000-8000-000000000002' } }).success).toBe(false);
  for (const change of [{ nextCursor: 3 }, { log: '', nextCursor: 2, more: true }, { log: 'a'.repeat(16385), nextCursor: 16387 },
    { log: 'a'.repeat(16382) + '🚀', nextCursor: 16388 }, { log: 'token=example', nextCursor: 15 }, { raw: 'output' }])
    expect(RemoteScriptLogSchema.safeParse({ ...page, ...change }).success).toBe(false);
});

it('keeps the action directory bounded and unambiguous and declares the owning launch decision', () => {
  const run = reads['workspace.runInfo'];
  const action = { actionId, name: 'Serve', oneShot: false, latest: null };
  expect(run.result.safeParse({ actions: [action] }).success).toBe(true);
  expect(run.result.safeParse({ actions: [action, { ...action, name: 'Other' }] }).success).toBe(false);
  expect(run.result.safeParse({ actions: [{ ...action, command: 'raw command' }] }).success).toBe(false);
  expect(run.result.safeParse({ actions: Array.from({ length: 129 }, (_, i) => ({ ...action, actionId: String(i) })) }).success).toBe(false);
  for (const [name, contract] of Object.entries({ ...reads, ...changes })) {
    expect(contract.launch).toBe(name.startsWith('mcp.') ? 'mcp' : name.toLowerCase().includes('setup') ? 'setup' : 'run');
  }
});

it('lists and reports MCP state without returning a launch command, endpoint or authorization material', () => {
  const names = [...Object.keys(reads), ...Object.keys(changes)];
  expect(names.filter(name => name.startsWith('mcp.'))).toEqual(['mcp.resolveComposed', 'mcp.gateway.status']);
  expect(names.filter(name => REMOTE_BASE_OPERATIONS.includes(name))).toEqual([]);
  expect(OperationCatalogSchema.safeParse({ operations: names.map(operation => ({ operation, revision: 1, state: 'available' })) }).success).toBe(true);
  const list = reads['mcp.resolveComposed'];
  const status = reads['mcp.gateway.status'];
  expect(list.params.safeParse({ repoRoot: '/local' }).success).toBe(false);
  const server = { name: 'tools', transport: 'stdio' };
  expect(list.result.safeParse({ servers: [server] }).success).toBe(true);
  for (const extra of [{ command: 'node' }, { args: [] }, { url: 'https://example.test' }, { env: {} }, { header: 'value' }])
    expect(list.result.safeParse({ servers: [{ ...server, ...extra }] }).success).toBe(false);
  const result = { running: false, servers: [{ name: 'tools', state: 'error', reason: 'missing-dependency' }] };
  expect(status.result.parse(result)).toEqual(result);
  expect(status.result.safeParse({ ...result, callbackUrl: 'https://example.test' }).success).toBe(false);
  expect(status.result.safeParse({ ...result, error: 'raw stderr' }).success).toBe(false);
});

it('requires the current Stop permission on each setup and run observation', () => {
  const setup = reads['workspace.setupInfo'].result, run = reads['workspace.runInfo'].result;
  const latest = { operationId, state: 'running' };
  const info = (current: object) => ({ actions: [{ actionId, name: 'Serve', oneShot: false, latest: current }] });
  for (const mayStop of [true, false]) {
    const current = { ...latest, mayStop };
    expect(setup.safeParse({ hasCommand: true, latest: current }).success).toBe(true);
    expect(run.safeParse(info(current)).success).toBe(true);
  }
  expect(setup.safeParse({ hasCommand: true, latest }).success).toBe(false);
  expect(run.safeParse(info(latest)).success).toBe(false);
});
