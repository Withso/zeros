import { z } from "zod";
import { REMOTE_DIRECTORY_MAX_AGE_MS, REMOTE_DIRECTORY_MIN_AGE_MS } from "./directory-contract.js";

// The control plane deploys without @zeros/protocol. machine-contract.test.ts keeps this mirror of
// packages/protocol/src/remote-machines.ts aligned.

const RemoteCapabilitySchema = z.enum(["read", "edit", "create-workspace", "commit-local", "push-publish", "run-agent", "terminal"]);
const RemoteDeviceKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const at = z.int().nonnegative();
const label = z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,100}$/u).refine(value => value === value.trim(), "No space around it");

export const REMOTE_MACHINE_CONTEXTS = Object.freeze({
  host: "zeros.remote.machine.v1/host",
  device: "zeros.remote.machine.v1/device",
  room: "zeros.remote.machine.v1/room",
});
export const REMOTE_MACHINE_PROOF_MS = 10 * 60_000;
export const REMOTE_PERSONAL_MACHINE_LIMIT = 200;
export const remoteMachineHostProof = (value: { accountId: string; organizationId: string | null; hostId: string; profileId: string; at: number }): string =>
  `${REMOTE_MACHINE_CONTEXTS.host}\0${JSON.stringify([value.accountId, value.organizationId, value.hostId, value.profileId, value.at])}`;
export const remoteMachineDeviceProof = (value: { accountId: string; machineId: string; at: number }): string =>
  `${REMOTE_MACHINE_CONTEXTS.device}\0${JSON.stringify([value.accountId, value.machineId, value.at])}`;

export const RemoteMachineEnrollSchema = z.strictObject({
  organizationId: uuid.nullable(), hostId: uuid, profileId: uuid, hostKey: RemoteDeviceKeySchema, name: label, at, signature,
});
const relayId = z.string().regex(/^[A-Za-z0-9_-]{21}[AQgw]$/);
export const RemoteMachineRoomSchema = z.strictObject({
  hostId: uuid, profileId: uuid, room: z.strictObject({ roomId: relayId, slot: relayId }).nullable(), at,
});
export const RemoteMachineReleaseSchema = z.strictObject({ freed: z.literal(true).optional() });
export const RemoteMachineReleasedSchema = z.strictObject({
  removal: z.strictObject({ body: z.string().max(1024), proof: signature }).nullable(),
});
export const RemoteMachineEnrolledSchema = z.strictObject({
  machineId: uuid, trust: z.strictObject({ sequence: z.int().positive(), key: RemoteDeviceKeySchema }),
});
export const RemoteMachineDeviceSchema = z.strictObject({ deviceKey: RemoteDeviceKeySchema, at, signature });
export const RemoteMachineDeviceRemovalSchema = z.strictObject({ deviceKey: RemoteDeviceKeySchema });
const rules = {
  trustedPeople: z.boolean().optional(), offlineHistory: z.enum(["allowed", "prohibited"]).optional(), automaticUpdates: z.boolean().optional(), agentsFromElsewhere: z.boolean().optional(),
  maxAgeMs: z.int().min(REMOTE_DIRECTORY_MIN_AGE_MS).max(REMOTE_DIRECTORY_MAX_AGE_MS).optional(),
};
export const RemoteMachineSettingsSchema = z.strictObject({ name: label.optional(), ...rules, expected: z.strictObject(rules).optional() })
  .refine(({ expected: _, ...change }) => Object.keys(change).length > 0, "Name something to change");

const person = {
  trusted: z.boolean(), fullTerminal: z.boolean(),
  projects: z.array(z.strictObject({
    projectId: uuid,
    capabilities: z.array(RemoteCapabilitySchema).min(1).max(7)
      .refine(names => new Set(names).size === names.length && (!names.includes("run-agent") || names.includes("read")), "Run agent needs Read"),
    otherWorkspaces: z.boolean(), workspaceLimit: z.int().nonnegative().max(1000).nullable(),
  })).max(200).refine(rows => new Set(rows.map(row => row.projectId)).size === rows.length, "A project is named twice"),
};
export const RemoteMachinePersonSchema = z.strictObject({
  ...person, allowTrust: z.literal(true).optional(), expected: z.strictObject(person).nullable().optional(),
}).refine(value => value.trusted || !value.fullTerminal, "A full terminal needs trust")
  .refine(value => value.trusted || !value.allowTrust, "Only someone trusted needs trust allowed");

export const RemoteMachineProjectSchema = z.strictObject({ name: label });
const nullableTime = z.iso.datetime().nullable();
export const RemoteMachineSchema = z.strictObject({
  machineId: uuid, kind: z.enum(["personal", "organization"]), organizationId: uuid.nullable(), name: z.string().max(100),
  hostId: uuid, profileId: uuid, hostKey: RemoteDeviceKeySchema, lastAnsweredAt: nullableTime,
  administer: z.boolean(),
  devices: z.array(RemoteDeviceKeySchema).max(20).nullable(),
  projects: z.array(uuid).max(200).optional(),
});
export type RemoteMachine = z.infer<typeof RemoteMachineSchema>;
export const RemoteMachineListSchema = z.strictObject({ machines: z.array(RemoteMachineSchema).max(1000) });
export const RemoteMachineDetailSchema = z.strictObject({
  machine: RemoteMachineSchema,
  settings: z.strictObject({
    trustedPeople: z.boolean(), offlineHistory: z.enum(["allowed", "prohibited"]), maxAgeMs: z.int().positive().nullable(),
    automaticUpdates: z.boolean().optional(), agentsFromElsewhere: z.boolean().optional(),
  }),
  people: z.array(z.strictObject({
    accountId: uuid, name: z.string().max(200), trusted: z.boolean(), fullTerminal: z.boolean(), devices: z.int().nonnegative(),
    projects: person.projects,
  })).max(200),
  organization: z.strictObject({
    members: z.array(z.strictObject({ accountId: uuid, name: z.string().max(200) })).max(1000),
    projects: z.array(z.strictObject({ projectId: uuid, name: z.string().max(200) })).max(1000),
  }).nullable(),
});
export type RemoteMachineDetail = z.infer<typeof RemoteMachineDetailSchema>;

/** Only a platform owner asks for it: connections between computers, for everybody. `paused`: by this switch, and since
 * when and by whom. `byServer`: by the server's own setting, which only a deploy ends. */
export const RemoteAccessPauseSchema = z.strictObject({
  paused: z.boolean(), byServer: z.boolean(), changedAt: nullableTime, changedBy: z.string().max(200).nullable(), reason: z.string().max(200).nullable(),
});
export type RemoteAccessPause = z.infer<typeof RemoteAccessPauseSchema>;
