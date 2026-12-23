import { z } from 'zod';
import { REMOTE_DIRECTORY_MAX_AGE_MS, REMOTE_DIRECTORY_MIN_AGE_MS } from './remote-directory';
import { RemoteCapabilitySchema, type RemoteCapability } from './remote-host';
import { RemoteDeviceKeySchema } from './remote-pairing';

/**
 * Enrolling a host with the control plane, and saying who may use it. Every
 * request carries a person's own sign-in. A host and a device also prove their
 * key, for this account and this purpose only.
 */

const uuid = z.uuid().refine(value => value === value.toLowerCase(), 'Use the lowercase form of this id');
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const at = z.int().nonnegative();
/** Printable text only: no control, bidi or line separator characters. */
const label = z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,100}$/u).refine(value => value === value.trim(), 'No space around it');

export const REMOTE_MACHINE_CONTEXTS = Object.freeze({
  host: 'zeros.remote.machine.v1/host',
  device: 'zeros.remote.machine.v1/device',
  room: 'zeros.remote.machine.v1/room',
});
/** A proof older or newer than this, by the control plane's clock, is refused. */
export const REMOTE_MACHINE_PROOF_MS = 10 * 60_000;
/** Computers one person can have enrolled as their own at the same time. */
export const REMOTE_PERSONAL_MACHINE_LIMIT = 20;

/** What the host's own key signs when `accountId` enrolls it. `organizationId` null: as that person's own machine. */
export const remoteMachineHostProof = (value: { accountId: string; organizationId: string | null; hostId: string; profileId: string; at: number }): string =>
  `${REMOTE_MACHINE_CONTEXTS.host}\0${JSON.stringify([value.accountId, value.organizationId, value.hostId, value.profileId, value.at])}`;
/** What a device's own key signs when `accountId` registers it for `machineId`. */
export const remoteMachineDeviceProof = (value: { accountId: string; machineId: string; at: number }): string =>
  `${REMOTE_MACHINE_CONTEXTS.device}\0${JSON.stringify([value.accountId, value.machineId, value.at])}`;

export const RemoteMachineEnrollSchema = z.strictObject({
  organizationId: uuid.nullable(), hostId: uuid, profileId: uuid, hostKey: RemoteDeviceKeySchema, name: label, at, signature,
});
const relayId = z.string().regex(/^[A-Za-z0-9_-]{21}[AQgw]$/);
/**
 * What a personal host says of its Relay room, signed under the `room` context
 * and sent without a person's sign-in. Null: it has none. A host learns from
 * the refusal that its owner removed it.
 */
export const RemoteMachineRoomSchema = z.strictObject({
  hostId: uuid, profileId: uuid, room: z.strictObject({ roomId: relayId, slot: relayId }).nullable(), at,
});
/** Removes the person's own computer. `freed`: Relay no longer has its room. */
export const RemoteMachineReleaseSchema = z.strictObject({ freed: z.literal(true).optional() });
/** For Relay, from whoever removed the computer, within half a minute. Null: it has no room there. */
export const RemoteMachineReleasedSchema = z.strictObject({
  removal: z.strictObject({ body: z.string().max(1024), proof: signature }).nullable(),
});
/** `trust`: the key this host pins, and follows from there. */
export const RemoteMachineEnrolledSchema = z.strictObject({
  machineId: uuid, trust: z.strictObject({ sequence: z.int().positive(), key: RemoteDeviceKeySchema }),
});
export const RemoteMachineDeviceSchema = z.strictObject({ deviceKey: RemoteDeviceKeySchema, at, signature });
export const RemoteMachineDeviceRemovalSchema = z.strictObject({ deviceKey: RemoteDeviceKeySchema });

const rules = {
  trustedPeople: z.boolean().optional(), offlineHistory: z.enum(['allowed', 'prohibited']).optional(), automaticUpdates: z.boolean().optional(),
  maxAgeMs: z.int().min(REMOTE_DIRECTORY_MIN_AGE_MS).max(REMOTE_DIRECTORY_MAX_AGE_MS).optional(),
};
/** Only what is named changes, and nothing when `expected` names a rule that has since changed. A personal machine has a name and nothing else to set. */
export const RemoteMachineSettingsSchema = z.strictObject({ name: label.optional(), ...rules, expected: z.strictObject(rules).optional() })
  .refine(({ expected: _, ...change }) => Object.keys(change).length > 0, 'Name something to change');

const person = {
  trusted: z.boolean(), fullTerminal: z.boolean(),
  projects: z.array(z.strictObject({
    projectId: uuid,
    capabilities: z.array(RemoteCapabilitySchema).min(1).max(7)
      .refine(names => new Set(names).size === names.length && (!names.includes('run-agent') || names.includes('read')), 'Run agent needs Read'),
    otherWorkspaces: z.boolean(), workspaceLimit: z.int().nonnegative().max(1000).nullable(),
  })).max(200).refine(rows => new Set(rows.map(row => row.projectId)).size === rows.length, 'A project is named twice'),
};
/**
 * Who a person is on this machine from now on. `expected` is what the caller
 * was looking at, null for someone not yet among its people: refused when that
 * has changed. `allowTrust` also turns `trustedPeople` on.
 */
export const RemoteMachinePersonSchema = z.strictObject({
  ...person, allowTrust: z.literal(true).optional(), expected: z.strictObject(person).nullable().optional(),
}).refine(value => value.trusted || !value.fullTerminal, 'A full terminal needs trust')
  .refine(value => value.trusted || !value.allowTrust, 'Only someone trusted needs trust allowed');

/** A project of the machine's organization, for repositories on its machines. It starts nothing in the cloud. */
export const RemoteMachineProjectSchema = z.strictObject({ name: label });
const nullableTime = z.iso.datetime().nullable();
/** A machine this person may use or administer. */
export const RemoteMachineSchema = z.strictObject({
  machineId: uuid, kind: z.enum(['personal', 'organization']), organizationId: uuid.nullable(), name: z.string().max(100),
  hostId: uuid, profileId: uuid, hostKey: RemoteDeviceKeySchema, lastAnsweredAt: nullableTime,
  administer: z.boolean(),
  /** This person's own devices there. Null: they administer it without being one of its people. */
  devices: z.array(RemoteDeviceKeySchema).max(20).nullable(),
  /** This person's own projects on an organization's machine, whatever they administer. Only in an answer to `?projects=1`. */
  projects: z.array(uuid).max(200).optional(),
});
export type RemoteMachine = z.infer<typeof RemoteMachineSchema>;
export const RemoteMachineListSchema = z.strictObject({ machines: z.array(RemoteMachineSchema).max(1000) });
/** For its administrators. */
export const RemoteMachineDetailSchema = z.strictObject({
  machine: RemoteMachineSchema,
  settings: z.strictObject({
    trustedPeople: z.boolean(), offlineHistory: z.enum(['allowed', 'prohibited']), maxAgeMs: z.int().positive().nullable(),
    automaticUpdates: z.boolean().optional(),
  }),
  people: z.array(z.strictObject({
    accountId: uuid, name: z.string().max(200), trusted: z.boolean(), fullTerminal: z.boolean(), devices: z.int().nonnegative(),
    projects: person.projects,
  })).max(200),
  /** Whom and what the organization has to choose from, the first of each by name. Null on a personal machine. */
  organization: z.strictObject({
    members: z.array(z.strictObject({ accountId: uuid, name: z.string().max(200) })).max(1000),
    projects: z.array(z.strictObject({ projectId: uuid, name: z.string().max(200) })).max(1000),
  }).nullable(),
});
export type RemoteMachineDetail = z.infer<typeof RemoteMachineDetailSchema>;

/** What an administrator chose for a person on an organization's computer. */
export type RemotePersonLevel = 'limited' | 'isolated' | 'trusted' | 'full';
type PersonTerms = { trusted: boolean; fullTerminal: boolean; projects: readonly { capabilities: readonly RemoteCapability[] }[] };

/**
 * The one place that names a person's level. Someone isolated isn't trusted and has Terminal, for a space that sees only
 * their own workspace: the signed list says it with fields every host reads, and one that holds no space refuses it.
 * `partly`: they have it in some of the projects they may change, which only a command can make. A host decides per project.
 */
export function remotePersonLevel({ trusted, fullTerminal, projects }: PersonTerms): { level: RemotePersonLevel; partly?: true } {
  if (trusted) return { level: fullTerminal ? 'full' : 'trusted' };
  const editable = projects.filter(({ capabilities }) => capabilities.includes('read') && capabilities.includes('edit'));
  const isolated = editable.filter(({ capabilities }) => capabilities.includes('terminal')).length;
  return isolated === 0 ? { level: 'limited' } : { level: 'isolated', ...(isolated < editable.length && { partly: true }) };
}
