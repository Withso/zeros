/**
 * Whether a computer can keep a space for someone its administrator hasn't trusted, for the choice "Isolated". Like
 * Zeros' own updates (remote-host-update.ts) it takes the destination `{ kind: 'host' }` and the `manage-agents` permission.
 * It is information: the host looks again each time it opens one.
 */
import { z } from 'zod';

/** `ready`, or one fixed word for what is missing. A client may not know a newer one, and never shows it. */
export const HostSpacesSchema = z.strictObject({ state: z.string().regex(/^[a-z][a-z-]{0,39}$/) });
export type HostSpaces = z.infer<typeof HostSpacesSchema>;
export const HOST_SPACES_READS = {
  'hostSpaces.show': { params: z.strictObject({}), result: HostSpacesSchema },
} as const;
export type HostSpacesRead = keyof typeof HOST_SPACES_READS;
