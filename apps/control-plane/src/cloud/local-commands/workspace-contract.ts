import { z } from "zod";
import type { LocalCommandInput } from "./contract.js";

// The control plane deploys without @zeros/protocol: this mirrors workspace-commands.ts, held by contract.test.ts.
export const WORKSPACE_COMMANDS_FEATURE = "workspace-commands-v1";
export const WORKSPACE_COMMAND_APPROVALS_FEATURE = "workspace-command-approvals-v1";

export const WorkspaceCommandStartSchema = z.object({ startId: z.string().uuid() }).strict();
export type WorkspaceCommandRun = { workspaceId: string; requestId: string; command: string; cwd: string; timeoutMs: number };
type Named = { id: string; name: string; title: string | null };
export type WorkspaceCommandApprovalView = { requestId: string; workspace: Named; chat: { id: string; title: string }; input: LocalCommandInput;
  target: Named & { asleep: boolean; cwd: string }; digest: string; createdAt: string; approvalDeadline: string };
export const WorkspaceCommandAnswerSchema = z.object({ decision: z.enum(["approve", "deny"]), digest: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export type WorkspaceCommandAnswer = z.infer<typeof WorkspaceCommandAnswerSchema>;
