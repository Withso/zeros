import type { AgentMessage, AgentTextMessage } from "@zeros/protocol/agent-messages";
import { getSetting, setSetting } from "../../platform/settings";

const dismissalsKey = "dismissed-codex-plans";

export function latestCodexPlan(messages: readonly AgentMessage[]): AgentTextMessage | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.kind !== "text" || message.parentToolId) continue;
    if (message.role === "user") return null;
    if (message.codexPlanReady && !message.retracted && message.text.trim()) return message;
  }
  return null;
}

function dismissals(): string[] {
  const value = getSetting<unknown>(dismissalsKey, []);
  return Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : [];
}

export function isCodexPlanDismissed(key: string): boolean {
  return dismissals().includes(key);
}

export function dismissCodexPlan(key: string): void {
  setSetting(dismissalsKey, [...dismissals().filter(value => value !== key).slice(-127), key]);
}

/** "Implement here": a message sent while the chat is still in Plan mode only
 * plans again, so nothing is sent unless Plan mode was actually left. */
export async function implementCodexPlanHere(steps: {
  exitPlanMode: () => Promise<boolean>;
  stillActive: () => boolean;
  send: () => Promise<unknown>;
  failed: (message: string) => void;
}): Promise<void> {
  let left: boolean;
  try {
    left = await steps.exitPlanMode();
  } catch {
    left = false;
  }
  if (!left) {
    steps.failed("Couldn't leave Plan mode.");
    return;
  }
  if (!steps.stillActive()) return;
  try {
    await steps.send();
  } catch {
    steps.failed("Couldn't implement the plan in this session.");
  }
}
