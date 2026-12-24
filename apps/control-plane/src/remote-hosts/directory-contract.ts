import { z } from "zod";

// The control plane deploys without @zeros/protocol. directory-contract.test.ts keeps this mirror of
// packages/protocol/src/remote-directory.ts aligned.

const RemoteCapabilitySchema = z.enum([
  "read", "edit", "create-workspace", "commit-local", "push-publish", "run-agent", "terminal",
]);
const RemoteDeviceKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const b64url = (bytes: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((bytes * 4) / 3)}}$`));
const positive = z.int().positive();
const unique = <T>(rows: readonly T[], key: (row: T) => string) => new Set(rows.map(key)).size === rows.length;
const label = z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,200}$/u);

export const REMOTE_DIRECTORY_CONTEXTS = Object.freeze({
  directory: "zeros.remote.directory.v1/document",
  key: "zeros.remote.directory.v1/key",
  request: "zeros.remote.directory.v1/request",
});
export const REMOTE_DIRECTORY_FORMATS = Object.freeze({ oldest: 1, newest: 3 });
export const REMOTE_DIRECTORY_MAX_BYTES = 2 * 1024 * 1024;
export const REMOTE_DIRECTORY_MIN_AGE_MS = 15 * 60_000;
export const REMOTE_DIRECTORY_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const REMOTE_DIRECTORY_DEFAULT_AGE_MS = 24 * 60 * 60_000;

const member = z.strictObject({
  accountId: uuid, name: label, role: z.enum(["owner", "admin", "member"]),
  trusted: z.boolean(),
  fullTerminal: z.boolean(),
  git: z.strictObject({ githubUserId: z.string().regex(/^[1-9][0-9]{0,19}$/), name: label, email: z.email().max(320) }).nullable(),
  devices: z.array(RemoteDeviceKeySchema).max(20),
  agentsMayControl: z.boolean().optional(),
  projects: z.array(z.strictObject({
    projectId: uuid,
    revision: positive,
    capabilities: z.array(RemoteCapabilitySchema).min(1).max(7)
      .refine(names => unique(names, name => name) && (!names.includes("run-agent") || names.includes("read")), "Run agent needs Read"),
    otherWorkspaces: z.boolean(),
    workspaceLimit: z.int().nonnegative().max(1000).nullable(),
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
  revision: positive,
  nonce: b64url(32),
  issuedAt: z.int().nonnegative(),
  maxAgeMs: z.int().min(REMOTE_DIRECTORY_MIN_AGE_MS).max(REMOTE_DIRECTORY_MAX_AGE_MS).nullable(),
  machine: z.strictObject({
    machineId: uuid, kind: z.enum(["personal", "organization"]),
    ownerId: uuid,
    trustedPeople: z.boolean(),
    offlineHistory: z.enum(["allowed", "prohibited"]),
    automaticUpdates: z.boolean().optional(),
    agentsFromElsewhere: z.boolean().optional(),
  }),
  projects: z.array(z.strictObject({ projectId: uuid, name: label })).max(200),
  members: z.array(member).max(200),
}).refine(({ projects, members }) => {
  const known = new Set(projects.map(project => project.projectId));
  return known.size === projects.length && unique(members, person => person.accountId) &&
    unique(members.flatMap(person => person.devices), key => key) &&
    members.every(person => unique(person.projects, project => project.projectId) && person.projects.every(project => known.has(project.projectId)));
}, "A person, device or project is listed twice, or a project is unknown")
  .refine(({ machine, members }) => members.every(person => (!person.trusted || machine.trustedPeople) && (!person.fullTerminal || person.trusted)),
    "Trust needs a machine that allows it, and a full terminal needs trust")
  .refine(({ machine, members, projects, maxAgeMs }) => machine.kind === "organization" ? maxAgeMs !== null
    : projects.length === 0 && members.length === 1 && members[0]!.accountId === machine.ownerId,
  "An organization machine has an age limit, and a personal one only its owner and no projects")
  .refine(({ machine, members }) => machine.kind === "personal" ? members.every(person => person.projects.length === 0)
    : members.every(person => person.agentsMayControl === undefined), "Agents are allowed per project on an organization machine")
  .refine(({ machine }) => machine.kind === "organization" || machine.agentsFromElsewhere === undefined, "A personal machine has no administrator")
  .refine(directory => directory.format >= directoryFormatFor(directory), "This format has no such field");
export type RemoteDirectory = z.infer<typeof RemoteDirectorySchema>;

export const RemoteSignedTextSchema = z.strictObject({
  payload: z.string().min(2), keyId: b64url(12), signature: b64url(64),
});
export type SignedText = z.infer<typeof RemoteSignedTextSchema>;

export const RemoteDirectoryKeySchema = z.strictObject({ format: z.literal(1), sequence: positive, key: RemoteDeviceKeySchema });
export type RemoteDirectoryKey = z.infer<typeof RemoteDirectoryKeySchema>;

export const RemoteDirectoryRequestSchema = z.strictObject({
  hostId: uuid, profileId: uuid, nonce: b64url(32), at: z.int().nonnegative(),
  formats: z.strictObject({ oldest: positive, newest: positive }).refine(({ oldest, newest }) => oldest <= newest),
  keySequence: positive,
  after: positive.nullable(),
});
export const RemoteDirectoryReplySchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("directory"), directory: RemoteSignedTextSchema, keys: z.array(RemoteSignedTextSchema).max(16) }),
  z.strictObject({ state: z.literal("unchanged") }),
]);
export type RemoteDirectoryReply = z.infer<typeof RemoteDirectoryReplySchema>;
