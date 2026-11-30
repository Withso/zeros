import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { readPlan } from "./renderers/plan-body";

export function readParkedCloudPlan(cwd: string | null, messages: readonly AgentMessage[]) {
  if (!isCloudWorkspace(cwd)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.kind === "text" && message.role === "user" && !message.queued) return null;
    if (message.kind !== "tool" || message.status !== "pending" || !/^ExitPlanMode$/i.test(message.title ?? "")) continue;
    const id = (message.rawOutput as { zerosPlanReview?: unknown } | null)?.zerosPlanReview;
    const text = readPlan(message.rawInput);
    if (typeof id === "string" && text) return { id, text };
  }
  return null;
}
