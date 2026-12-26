/**
 * What one person allowed their agents on a connected computer for longer than once, to look at and take back.
 * Each takes the destination `{ kind: 'host' }`. A person reads and changes only their own.
 */
import { z } from 'zod';

/** The most a computer keeps for one person. The oldest goes first. */
export const REMOTE_APPROVALS_MAX = 200;

const approvalId = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
export const HostApprovalSchema = z.strictObject({
  approvalId, provider: z.string().min(1).max(64),
  /** What is allowed, in the computer's words: a command, or everything of a kind. */
  text: z.string().min(1).max(512),
  repository: z.string().min(1).max(256),
  /** Only in this chat. Its title is null where the computer has none to show. Without it, in the whole repository. */
  chat: z.strictObject({ title: z.string().max(256).nullable() }).optional(),
});
export type HostApproval = z.infer<typeof HostApprovalSchema>;

export const HOST_APPROVAL_CHANGES = {
  'hostApprovals.remove': { params: z.strictObject({ approvalId }), result: z.strictObject({ removed: z.literal(true) }) },
} as const;
export const HOST_APPROVAL_READS = {
  'hostApprovals.list': { params: z.strictObject({}), result: z.strictObject({ approvals: z.array(HostApprovalSchema).max(REMOTE_APPROVALS_MAX) }) },
} as const;
