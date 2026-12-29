import { z } from 'zod';
import { redactLogSecrets } from './scrub';

const operationId = z.uuid().refine(value => value === value.toLowerCase());
const count = z.int().nonnegative();
const label = z.string().min(1).max(128).refine(value =>
  value === value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value) && redactLogSecrets(value) === value);
const actionId = label;
const empty = z.strictObject({});
const encoder = new TextEncoder();
export const REMOTE_SCRIPT_LOG_BYTES = 16 * 1024;

// Scan the stream against the host's own credentials before retaining or slicing it.
// Cursors count bytes of the sanitized stream. An evicted prefix advances cursor and sets truncated.
export const RemoteScriptLogSchema = z.strictObject({
  operationId, cursor: count, nextCursor: count, truncated: z.boolean(), more: z.boolean(),
  log: z.string().max(REMOTE_SCRIPT_LOG_BYTES),
}).refine(page => {
  const size = encoder.encode(page.log).byteLength;
  return size <= REMOTE_SCRIPT_LOG_BYTES && page.nextCursor === page.cursor + size && (!page.more || size > 0) &&
    !/[\uD800-\uDFFF]/u.test(page.log) && redactLogSecrets(page.log) === page.log;
});
export type RemoteScriptLog = z.infer<typeof RemoteScriptLogSchema>;

const page = z.strictObject({ operationId, cursor: count.optional() });
const setup = z.strictObject({
  setupRestoreId: z.uuid().optional(),
  hasCommand: z.boolean(),
  latest: z.strictObject({ operationId, mayStop: z.boolean(), state: z.enum(['running', 'passed', 'failed', 'stopped']) }).nullable(),
  output: RemoteScriptLogSchema.optional(),
}).refine(info => !info.output || info.output.operationId === info.latest?.operationId);
const action = z.strictObject({
  actionId, name: label, oneShot: z.boolean(),
  latest: z.strictObject({ operationId, mayStop: z.boolean(), state: z.enum(['running', 'finished', 'failed', 'stopped']) }).nullable(),
});
const server = z.strictObject({ name: label, transport: z.enum(['stdio', 'http', 'sse']) });
const status = z.discriminatedUnion('state', [
  z.strictObject({ name: label, state: z.literal('connected'), toolCount: count }),
  z.strictObject({ name: label, state: z.literal('needs-auth') }),
  z.strictObject({ name: label, state: z.literal('error'), reason: z.enum(['missing-dependency', 'unavailable']) }),
]);
const distinct = (ids: string[]) => new Set(ids).size === ids.length;

// The destination supplies the workspace. MCP reads inspect the host's existing state without starting a server.
export const REMOTE_SCRIPT_READS = {
  'workspace.setupInfo': {
    launch: 'setup',
    params: z.union([z.strictObject({ includeRestore: z.literal(true).optional(), statusOnly: z.boolean().optional(), omitLog: z.boolean().optional() }), page]),
    result: setup,
  },
  'workspace.runInfo': {
    launch: 'run', params: empty,
    result: z.strictObject({ actions: z.array(action).max(128).refine(rows => distinct(rows.map(row => row.actionId))) }),
  },
  'workspace.runLog': {
    launch: 'run', params: page.extend({ actionId }), result: RemoteScriptLogSchema,
  },
  'mcp.resolveComposed': {
    launch: 'mcp', params: empty,
    result: z.strictObject({ servers: z.array(server).max(128).refine(rows => distinct(rows.map(row => row.name))) }),
  },
  'mcp.gateway.status': {
    launch: 'mcp', params: empty,
    result: z.strictObject({ running: z.boolean(), servers: z.array(status).max(128).refine(rows => distinct(rows.map(row => row.name))) }),
  },
} as const;

// A host claims the start receipt and the workspace/action slot together. A second start cannot adopt the first.
// Recheck decideLaunch and the starter's access throughout execution. Stop belongs to that person across devices and to the workspace owner.
const start = z.discriminatedUnion('alreadyRunning', [
  z.strictObject({ alreadyRunning: z.literal(false), operationId }),
  z.strictObject({ alreadyRunning: z.literal(true) }),
]);
const stopped = z.strictObject({ operationId, stopped: z.boolean() });
export const REMOTE_SCRIPT_CHANGES = {
  'workspace.rerunSetup': { launch: 'setup', params: z.strictObject({ setupRestoreId: z.uuid().optional() }), result: start },
  'workspace.stopSetup': { launch: 'setup', params: z.strictObject({ operationId }), result: stopped },
  'workspace.startRun': { launch: 'run', params: z.strictObject({ actionId }), result: start },
  'workspace.stopRun': { launch: 'run', params: z.strictObject({ actionId, operationId }), result: stopped },
} as const;

export const REMOTE_SCRIPT_FAILURES = {
  'script-not-configured': 'This action is not configured on the host.',
  'script-dependency-missing': 'A dependency is missing on the host.',
  'script-not-owned': 'Only the person who started this run or the workspace owner can stop it.',
} as const;
