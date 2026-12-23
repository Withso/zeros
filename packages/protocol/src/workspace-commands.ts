import { z } from "zod";
import { LOCAL_COMMAND_LIMITS, LocalCommandInputSchema } from "./local-commands";

// A command an agent in one Cloud workspace runs in another of the same person, after they allowed it in the Zeros app.

/** A worker that asks for such a command (with config.workspaceCommands) and runs one approved for its own workspace. */
export const WORKSPACE_COMMANDS_FEATURE = "workspace-commands-v1";
/** X-Zeros-Client-Features at an app's registration: it shows these questions. Only such an app is asked, or may answer. */
export const WORKSPACE_COMMAND_APPROVALS_FEATURE = "workspace-command-approvals-v1";

const uuid = z.string().uuid(), iso = z.string().datetime(), digest = z.string().regex(/^[0-9a-f]{64}$/);
/** The same startId again returns the same command, so a lost reply never starts a second one. */
export const WorkspaceCommandStartSchema = z.object({ startId: uuid }).strict();
export const WorkspaceCommandRunSchema = z.object({ workspaceId: uuid, requestId: uuid, command: LocalCommandInputSchema.shape.command,
  cwd: z.string().min(1).max(LOCAL_COMMAND_LIMITS.cwdChars * 2), timeoutMs: z.number().int().min(1).max(LOCAL_COMMAND_LIMITS.extendedTimeoutMs) }).strict();
export type WorkspaceCommandRun = z.infer<typeof WorkspaceCommandRunSchema>;
export const WorkspaceCommandStartReplySchema = z.object({ command: WorkspaceCommandRunSchema.nullable() }).strict();
/** False once the command ended for its asker: stopped there, or past its time. */
export const WorkspaceCommandStateSchema = z.object({ running: z.boolean() }).strict();

const workspace = z.object({ id: uuid, name: z.string().max(120), title: z.string().max(120).nullable() }).strict();
export const WorkspaceCommandApprovalViewSchema = z.object({ requestId: uuid, workspace,
  chat: z.object({ id: z.string().min(1).max(256), title: z.string().max(4096) }).strict(), input: LocalCommandInputSchema,
  /** `cwd`: where it runs, in full. */
  target: workspace.extend({ asleep: z.boolean(), cwd: z.string().min(1).max(LOCAL_COMMAND_LIMITS.cwdChars * 2) }).strict(),
  digest, createdAt: iso, approvalDeadline: iso }).strict();
export type WorkspaceCommandApprovalView = z.infer<typeof WorkspaceCommandApprovalViewSchema>;
/** `digest`: the shown view's, so the answer fits only what was shown. */
export const WorkspaceCommandAnswerSchema = z.object({ decision: z.enum(["approve", "deny"]), digest }).strict();
export type WorkspaceCommandAnswer = z.infer<typeof WorkspaceCommandAnswerSchema>;
