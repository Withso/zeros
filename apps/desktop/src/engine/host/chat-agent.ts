import type { AvailableCommand, UsageUpdateNotification } from "@zeros/protocol/agent-events";
import { REMOTE_CHAT_AGENT_LIMITS as LIMIT, type RemoteChatAgent } from "@zeros/protocol/remote-chat-agent";
import { boundRemoteText } from "./operation-params";

/** An agent's commands as an app may show them: each name once, a long description cut. */
export function agentCommands(commands: readonly AvailableCommand[]): NonNullable<RemoteChatAgent["commands"]> {
  const shown = new Map<string, NonNullable<RemoteChatAgent["commands"]>[number]>();
  for (const { name, description, input, kind } of commands) {
    if (shown.size >= LIMIT.commands) break;
    if (typeof name !== "string" || !/^[^\s\p{C}]+$/u.test(name) || name.length > LIMIT.name || shown.has(name)) continue;
    const hint = input?.hint?.trim();
    shown.set(name, { name, description: boundRemoteText(typeof description === "string" ? description.trim() : "", LIMIT.description),
      ...(hint && { hint: boundRemoteText(hint, LIMIT.hint) }), ...((kind === "command" || kind === "skill") && { kind }) });
  }
  return [...shown.values()];
}

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000;

/** An update may name only what changed. Without a size there is nothing to show. */
export function agentContext(before: RemoteChatAgent["context"], { used, size, autoCompactAt, categories }: UsageUpdateNotification): RemoteChatAgent["context"] {
  const next = { used: count(used) ? used : before?.used, size: count(size) && size > 0 ? size : before?.size };
  if (next.used === undefined || next.size === undefined) return before;
  const named = categories?.flatMap(({ name, tokens, kind }) => count(tokens) && name.trim() ? [{ name: name.trim().slice(0, LIMIT.name), tokens, ...(kind && { kind }) }] : []).slice(0, LIMIT.categories) ?? before?.categories;
  return { used: next.used, size: next.size, autoCompactAt: autoCompactAt === undefined ? before?.autoCompactAt ?? null : count(autoCompactAt) ? autoCompactAt : null,
    ...(named?.length && { categories: named }) };
}
