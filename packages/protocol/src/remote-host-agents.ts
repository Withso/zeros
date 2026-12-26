/**
 * Agents on the computer itself, before any workspace exists there: which it has, signing one in, and which its owner
 * allows. Each takes the destination `{ kind: 'host' }` and the `manage-agents` permission, which the host works out:
 * on an organization's computer its administrators have it, elsewhere the owner's own devices. Nothing here names a path
 * (but where `zeros` itself lies, for who asks), a digest or an account. `agents.list` still says what a chat may use, to everyone who may run agents.
 */
import { z } from 'zod';
import {
  RemoteAgentInstallFailureSchema, RemoteAgentLinkProviderSchema, RemoteAgentProviderSchema, REMOTE_AGENT_PROVIDERS, RemoteAgentRowSchema, RemoteAgentSignInLinkResultSchema,
  RemoteAgentSignInStateSchema, RemoteAgentVersionSchema,
} from './remote-agents';

const uuid = z.uuid().refine(value => value === value.toLowerCase(), 'Use the lowercase form of this id');
const size = { cols: z.int().min(2).max(500), rows: z.int().min(1).max(200) };
const terminal = z.strictObject({ terminalId: uuid });
const link = z.strictObject({ signInId: uuid });
/** Providers whose own login runs in a terminal. */
export const HostAgentTerminalProviderSchema = z.enum(['claude', 'codex', 'opencode']);

/** How the last installation or update of an agent there ended. One that was cancelled leaves none. */
export const HostAgentInstallOutcomeSchema = z.enum(['installed', 'updated', ...RemoteAgentInstallFailureSchema.options]);
export type HostAgentInstallOutcome = z.infer<typeof HostAgentInstallOutcomeSchema>;

export const HostAgentRowSchema = RemoteAgentRowSchema.safeExtend({
  /** False: Zeros doesn't run this agent on such a computer yet. `allowed` false beside true: its owner turned it off. */
  offered: z.boolean(),
  ways: z.array(z.enum(['link', 'terminal'])).max(2),
  /** One sign-in runs per agent. A device sees that another one's does, and nothing else of it. */
  signingIn: z.discriminatedUnion('by', [
    z.strictObject({ by: z.literal('this-device'), signInId: uuid }),
    z.strictObject({ by: z.literal('this-device-terminal'), terminalId: uuid }),
    z.strictObject({ by: z.literal('another-device') }),
  ]).optional(),
  // The next four only when `installs` asked for them (revision 2 of the list).
  /** The version Zeros would install here, and use. Null: it has none, or its owner chose the program by hand. */
  installable: RemoteAgentVersionSchema.nullable().optional(),
  /** Everyone who may manage the agents sees it and may cancel it. Null: nothing to count now. */
  installing: z.strictObject({ percent: z.int().min(0).max(100).nullable() }).optional(),
  /** The version that would replace the copy of Zeros' own that runs here. */
  newer: RemoteAgentVersionSchema.optional(),
  lastInstall: z.strictObject({ outcome: HostAgentInstallOutcomeSchema, at: z.int().nonnegative() }).optional(),
});
export type HostAgentRow = z.infer<typeof HostAgentRowSchema>;
/** One line to paste there, so nothing in it that a person wouldn't see. */
export const HostZerosCommandSchema = z.string().min(1).max(4_096).regex(/^\P{C}+$/u);
export const HostAgentsListSchema = z.strictObject({
  agents: z.array(HostAgentRowSchema).max(REMOTE_AGENT_PROVIDERS.length)
    .refine(rows => new Set(rows.map(row => row.provider)).size === rows.length, 'Each provider once'),
  checkedAt: z.int().nonnegative(),
  /** Only when `command` asked for it (revision 3): how a person starts `zeros` there, its name or its whole path. */
  command: HostZerosCommandSchema.optional(),
});
export type HostAgentsList = z.infer<typeof HostAgentsListSchema>;

export const HOST_AGENT_CHANGES = {
  'hostAgents.signIn': { params: z.strictObject({ provider: HostAgentTerminalProviderSchema, ...size }), result: terminal },
  'hostAgents.signInLink': { params: z.strictObject({ provider: RemoteAgentLinkProviderSchema }), result: RemoteAgentSignInLinkResultSchema },
  'hostAgents.signInCancel': { params: z.union([link, terminal]), result: z.strictObject({ cancelled: z.boolean() }) },
  'hostAgents.write': {
    params: terminal.extend({ data: z.string().min(1).max(8192).refine(text => !/[\uD800-\uDFFF]/u.test(text)) }), result: terminal,
  },
  'hostAgents.resize': { params: terminal.extend(size), result: terminal },
  /** Installs the version this computer's Zeros comes with, or updates to it. It answers at once: the list says how far it is and how it ended. */
  'hostAgents.install': { params: z.strictObject({ provider: RemoteAgentProviderSchema }), result: z.strictObject({ provider: RemoteAgentProviderSchema }) },
  'hostAgents.cancel': { params: z.strictObject({ provider: RemoteAgentProviderSchema }), result: z.strictObject({ cancelled: z.boolean() }) },
  /** The owner's choice for every device. A turn already running finishes. */
  'hostAgents.allow': { params: z.strictObject({ provider: RemoteAgentProviderSchema, allowed: z.boolean() }), result: z.strictObject({ provider: RemoteAgentProviderSchema, allowed: z.boolean() }) },
} as const;
export type HostAgentChange = keyof typeof HOST_AGENT_CHANGES;

export const HOST_AGENT_READS = {
  'hostAgents.list': { params: z.strictObject({ refresh: z.boolean().optional(), installs: z.literal(true).optional(), command: z.literal(true).optional() }), result: HostAgentsListSchema },
  'hostAgents.signInState': { params: link, result: RemoteAgentSignInStateSchema },
  'hostAgents.terminal': {
    params: terminal.extend({ after: z.int().nonnegative().optional() }),
    result: terminal.extend({ output: z.string().max(32_768), next: z.int().nonnegative(), gap: z.boolean() }),
  },
} as const;
export type HostAgentRead = keyof typeof HOST_AGENT_READS;
