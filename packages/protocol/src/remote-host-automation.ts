/**
 * "Agents from elsewhere" on a connected computer: what one person lets agents on other machines and in Cloud start there.
 * Each takes the destination `{ kind: 'host' }`. A person reads and changes only their own choice, and needs Run agent.
 */
import { z } from 'zod';
import { RemoteAutomationSchema } from './agent-handover';

export const HostAutomationSchema = z.strictObject({
  /** Null: they never chose, so each piece of work asks. */
  setting: RemoteAutomationSchema.nullable(),
  /** What "Always" can name now: their projects there, or the repositories of a computer that has no projects. */
  kind: z.enum(['projects', 'repositories']),
  projects: z.array(z.strictObject({
    projectId: z.string().min(1).max(256), revision: z.int().positive().nullable(), name: z.string().min(1).max(256),
  })).max(200),
  /** An administrator's rule for the whole computer. It wins over every choice. */
  administrator: z.enum(['allowed', 'disabled']).nullable(),
  /** Whether it takes work that Zeros' server passes on, and work that an app carries here for another computer. Until it does,
   * an app offers no choice about it. */
  fromServer: z.boolean(), fromComputers: z.boolean(),
});
export type HostAutomation = z.infer<typeof HostAutomationSchema>;

export const HOST_AUTOMATION_CHANGES = {
  'hostAutomation.set': { params: z.strictObject({ setting: RemoteAutomationSchema }), result: z.strictObject({ saved: z.literal(true) }) },
} as const;
export const HOST_AUTOMATION_READS = {
  'hostAutomation.show': { params: z.strictObject({}), result: HostAutomationSchema },
} as const;
