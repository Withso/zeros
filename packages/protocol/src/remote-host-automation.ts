/**
 * "Agents from elsewhere" on a connected computer: what one person lets agents on other machines and in Cloud start there.
 * Each takes the destination `{ kind: 'host' }`. A person reads and changes only their own choice, and needs Run agent.
 */
import { z } from 'zod';
import { RemoteAutomationSchema, type RemoteAutomation } from './agent-handover';

const project = z.strictObject({ projectId: z.string().min(1).max(256), revision: z.int().positive().nullable(), name: z.string().min(1).max(256) });
export const HostAutomationSchema = z.strictObject({
  /** Null: they never chose, so each piece of work asks. */
  setting: RemoteAutomationSchema.nullable(),
  /** What "Always" can name now: their projects there, or the repositories of a computer that has no projects. */
  kind: z.enum(['projects', 'repositories']),
  projects: z.array(project).max(200),
  /** What "Always" names for the repository that was asked about. Null: nothing. Absent where none was, since older apps don't know it. */
  repository: project.nullable().optional(),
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
  /** `repositoryId`: this computer's ID for a repository. An older computer refuses the question. */
  'hostAutomation.show': { params: z.strictObject({ repositoryId: z.string().min(1).max(256).optional() }), result: HostAutomationSchema },
} as const;

/** How a piece of work came to that computer: from the person's own app there, passed on by Zeros' server, or carried for another computer. */
export type HandoverWay = 'app' | 'server' | 'carried';
/**
 * The setting after "Always allow in <project>" on a card, to be saved with `hostAutomation.set`. Null: the card doesn't offer it.
 * `projectId` and the name on the button are those of `repository` in the answer: a project can have more than one, and opens whole.
 * One press opens what the button names and nothing beside it: this project, for work that comes this way (and from the person's
 * own app, which "Always" covers everywhere). The switches for the other ways belong to the whole list, so where turning one on
 * would open more projects, or one that is on would open this project to it too, the person chooses in Settings.
 */
export function automationAllowing({ setting, projects, administrator, fromServer, fromComputers }: HostAutomation, projectId: string, way: HandoverWay): RemoteAutomation | null {
  const project = projects.find(row => row.projectId === projectId);
  if (!project || administrator === 'disabled' || setting?.agents === 'disabled' || (way === 'server' && !fromServer) || (way === 'carried' && !fromComputers)) return null;
  const before = setting?.agents === 'always' ? setting : { cloud: false, computers: false, projects: [] };
  const others = before.projects.filter(row => row.projectId !== projectId), known = before.projects.some(row => row.projectId === projectId && row.revision === project.revision);
  const cloud = way === 'server', computers = way === 'carried';
  if (others.length >= 200 || (others.length > 0 && ((cloud && !before.cloud) || (computers && !before.computers)))) return null;
  if (!known && ((before.cloud && !cloud) || (before.computers && !computers))) return null;
  return { agents: 'always', cloud: before.cloud || cloud, computers: before.computers || computers, projects: [...others, { projectId, revision: project.revision }] };
}
