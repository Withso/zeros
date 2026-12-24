import { z } from 'zod';
import { RemoteCapabilitySchema } from './remote-host';
import { RemoteDeviceKeySchema } from './remote-pairing';

/**
 * The directory: who may do what on one enrolled host, signed by the control
 * plane for that host alone. It only narrows what the host's owner granted a
 * device. It names no repository, workspace, chat, file or path.
 *
 * What is signed is the document's exact text, so neither side re-encodes it.
 */

const uuid = z.uuid().refine(value => value === value.toLowerCase(), 'Use the lowercase form of this id');
const b64url = (bytes: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((bytes * 4) / 3)}}$`));
const positive = z.int().positive();
const unique = <T>(rows: readonly T[], key: (row: T) => string) => new Set(rows.map(key)).size === rows.length;
/** Printable text only: no control, bidi or line separator characters. */
const label = z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,200}$/u);

export const REMOTE_DIRECTORY_CONTEXTS = Object.freeze({
  directory: 'zeros.remote.directory.v1/document',
  key: 'zeros.remote.directory.v1/key',
  request: 'zeros.remote.directory.v1/request',
});
/**
 * The formats this code reads, sent with every request. A strict document
 * cannot gain a field, so any new one is a new format. The control plane signs
 * the oldest that says everything, up to the newest a host reads. What a format
 * cannot say, it leaves out as less access: a host is never sent a permission
 * without the limit that came with it.
 *
 * Format 2 adds `automaticUpdates` and `agentsMayControl`, format 3 `agentsFromElsewhere`. Anything after that is format 4.
 */
export const REMOTE_DIRECTORY_FORMATS = Object.freeze({ oldest: 1, newest: 3 });
/** Two hundred people in twenty projects each take about 900 KB. An edit that would pass this is refused to the administrator. */
export const REMOTE_DIRECTORY_MAX_BYTES = 2 * 1024 * 1024;
export const REMOTE_DIRECTORY_MIN_AGE_MS = 15 * 60_000;
export const REMOTE_DIRECTORY_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const REMOTE_DIRECTORY_DEFAULT_AGE_MS = 24 * 60 * 60_000;

const member = z.strictObject({
  accountId: uuid, name: label, role: z.enum(['owner', 'admin', 'member']),
  /** Named by an administrator for this machine. Membership and role never imply it. */
  trusted: z.boolean(),
  /** May use the account's ordinary shell here. Only for a trusted person. */
  fullTerminal: z.boolean(),
  /** The identity their commits take; null when they connected no GitHub account. */
  git: z.strictObject({ githubUserId: z.string().regex(/^[1-9][0-9]{0,19}$/), name: label, email: z.email().max(320) }).nullable(),
  devices: z.array(RemoteDeviceKeySchema).max(20),
  /** Format 2, on a personal machine: agents there may work on the owner's other machines. Absent: no. */
  agentsMayControl: z.boolean().optional(),
  projects: z.array(z.strictObject({
    projectId: uuid,
    /** Moves each time what this person may read of this project changes, so losing and regaining it is never the same access. */
    revision: positive,
    capabilities: z.array(RemoteCapabilitySchema).min(1).max(7)
      .refine(names => unique(names, name => name) && (!names.includes('run-agent') || names.includes('read')), 'Run agent needs Read'),
    /** Off: only what the same device started. */
    otherWorkspaces: z.boolean(),
    workspaceLimit: z.int().nonnegative().max(1000).nullable(),
    /** Format 2, on an organization machine: this person's agents in this project may work on other machines. Absent: no. */
    agentsMayControl: z.boolean().optional(),
  })).max(200),
});

/** The oldest format that says everything in it. */
export const directoryFormatFor = ({ machine, members }: {
  machine: { automaticUpdates?: boolean | undefined; agentsFromElsewhere?: boolean | undefined };
  members: readonly { agentsMayControl?: boolean | undefined; projects: readonly { agentsMayControl?: boolean | undefined }[] }[];
}): 1 | 2 | 3 => machine.agentsFromElsewhere !== undefined ? 3 : machine.automaticUpdates !== undefined ||
  members.some(person => person.agentsMayControl !== undefined || person.projects.some(project => project.agentsMayControl !== undefined)) ? 2 : 1;

export const RemoteDirectorySchema = z.strictObject({
  format: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  audience: z.strictObject({ hostId: uuid, profileId: uuid, hostKey: RemoteDeviceKeySchema }),
  /** Moves with every change to what follows it, and never back. */
  revision: positive,
  /** The host's own, from the request this answers: proof that the answer is new. */
  nonce: b64url(32),
  /** Shown to people. A host judges age by its own count, never by this. */
  issuedAt: z.int().nonnegative(),
  /** How long this host may work without another answer. Null: no limit, on a personal machine only. */
  maxAgeMs: z.int().min(REMOTE_DIRECTORY_MIN_AGE_MS).max(REMOTE_DIRECTORY_MAX_AGE_MS).nullable(),
  machine: z.strictObject({
    machineId: uuid, kind: z.enum(['personal', 'organization']),
    /** The account or organization it belongs to. */
    ownerId: uuid,
    /** Whether an administrator may name trusted people here at all. */
    trustedPeople: z.boolean(),
    /** Whether a device may keep this machine's chats after it disconnects. */
    offlineHistory: z.enum(['allowed', 'prohibited']),
    /** Format 2: whether it installs new versions of Zeros by itself. Absent: yes. */
    automaticUpdates: z.boolean().optional(),
    /** Format 3, on an organization machine: whether agents on other machines and in Cloud may hand work to agents here. It can
     * only forbid. Absent: each person decides for themselves. */
    agentsFromElsewhere: z.boolean().optional(),
  }),
  projects: z.array(z.strictObject({ projectId: uuid, name: label })).max(200),
  members: z.array(member).max(200),
}).refine(({ projects, members }) => {
  const known = new Set(projects.map(project => project.projectId));
  return known.size === projects.length && unique(members, person => person.accountId) &&
    unique(members.flatMap(person => person.devices), key => key) &&
    members.every(person => unique(person.projects, project => project.projectId) && person.projects.every(project => known.has(project.projectId)));
}, 'A person, device or project is listed twice, or a project is unknown')
  .refine(({ machine, members }) => members.every(person => (!person.trusted || machine.trustedPeople) && (!person.fullTerminal || person.trusted)),
    'Trust needs a machine that allows it, and a full terminal needs trust')
  .refine(({ machine, members, projects, maxAgeMs }) => machine.kind === 'organization' ? maxAgeMs !== null
    : projects.length === 0 && members.length === 1 && members[0]!.accountId === machine.ownerId,
  'An organization machine has an age limit, and a personal one only its owner and no projects')
  .refine(({ machine, members }) => machine.kind === 'personal' ? members.every(person => person.projects.length === 0)
    : members.every(person => person.agentsMayControl === undefined), 'Agents are allowed per project on an organization machine')
  .refine(({ machine }) => machine.kind === 'organization' || machine.agentsFromElsewhere === undefined, 'A personal machine has no administrator')
  .refine(directory => directory.format >= directoryFormatFor(directory), 'This format has no such field');
export type RemoteDirectory = z.infer<typeof RemoteDirectorySchema>;

/** Exact text, the key that signed it, and an Ed25519 signature over `<context>\0<text>`. */
export const RemoteSignedTextSchema = z.strictObject({
  payload: z.string().min(2), keyId: b64url(12), signature: b64url(64),
});
export type RemoteSignedText = z.infer<typeof RemoteSignedTextSchema>;

/** The issuer's next key, signed by the one before it. A host follows these one at a time from the key it pinned. */
export const RemoteDirectoryKeySchema = z.strictObject({ format: z.literal(1), sequence: positive, key: RemoteDeviceKeySchema });
export type RemoteDirectoryKey = z.infer<typeof RemoteDirectoryKeySchema>;

/** Signed by the host's own key, so it asks without any person's sign-in. */
export const RemoteDirectoryRequestSchema = z.strictObject({
  hostId: uuid, profileId: uuid, nonce: b64url(32), at: z.int().nonnegative(),
  formats: z.strictObject({ oldest: positive, newest: positive }).refine(({ oldest, newest }) => oldest <= newest),
  /** The issuer key it trusts, so the answer brings what it missed. */
  keySequence: positive,
  /** The revision it holds: the answer waits for a newer one, up to the route's limit. */
  after: positive.nullable(),
});
/**
 * `unchanged`: nothing newer came while the request waited. It proves nothing,
 * so the host's directory keeps ageing. The host asks for a fresh copy (`after`
 * null) every hour, or sooner when its age limit needs it.
 */
export const RemoteDirectoryReplySchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('directory'), directory: RemoteSignedTextSchema, keys: z.array(RemoteSignedTextSchema).max(16) }),
  z.strictObject({ state: z.literal('unchanged') }),
]);
