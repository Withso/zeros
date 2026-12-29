/**
 * Zeros itself on another computer: its version, a newer one, and installing it. Like the computer's agents
 * (remote-host-agents.ts), each takes the destination `{ kind: 'host' }` and the `manage-agents` permission.
 */
import { z } from 'zod';

/** A version as people read it, such as `0.4.1`, or `Build 41` for one that has no name. */
export const HostVersionSchema = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z .+-]{0,31}$/);
/** How the last update that somebody asked for ended. One that the computer did by itself leaves none. */
export const HostUpdateOutcomeSchema = z.enum(['updated', 'no-space', 'download-failed', 'not-started', 'failed']);
export type HostUpdateOutcome = z.infer<typeof HostUpdateOutcomeSchema>;

const count = z.int().nonnegative();
export const HostUpdateBlockersSchema = z.strictObject({
  terminals: count, agents: count, signIns: count, installations: count,
});
export type HostUpdateBlockers = z.infer<typeof HostUpdateBlockersSchema>;

export const HostUpdateSchema = z.strictObject({
  version: HostVersionSchema,
  /** The newest release its own signed feed has, when it is newer. */
  available: HostVersionSchema.optional(),
  /** `waiting`: asked for by a person or their app, and something still runs there. `by-hand`: nothing on that computer installs updates. */
  state: z.enum(['idle', 'waiting', 'updating', 'by-hand']),
  blockers: HostUpdateBlockersSchema.optional(),
  lastUpdate: z.strictObject({ outcome: HostUpdateOutcomeSchema, at: z.int().nonnegative(), version: HostVersionSchema }).optional(),
});
export type HostUpdate = z.infer<typeof HostUpdateSchema>;

export const HOST_UPDATE_CHANGES = {
  /**
   * Installs the newest release once nothing runs there, also after a restart. It answers at once, and twice is once.
   * Revision 2 takes `byItself`: the person's own app asked, not the person. Only a computer of theirs follows, once for each
   * version, and it waits until it is quiet there. It says its version either way.
   */
  'hostUpdate.start': { params: z.strictObject({ byItself: z.literal(true).optional() }), result: z.strictObject({ version: HostVersionSchema }) },
  /** Only while it waits. */
  'hostUpdate.cancel': { params: z.strictObject({}), result: z.strictObject({ cancelled: z.boolean() }) },
} as const;
export type HostUpdateChange = keyof typeof HOST_UPDATE_CHANGES;
export const HOST_UPDATE_READS = {
  'hostUpdate.show': { params: z.strictObject({ includeBlockers: z.literal(true).optional() }), result: HostUpdateSchema },
} as const;
export type HostUpdateRead = keyof typeof HOST_UPDATE_READS;
