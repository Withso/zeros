import type {
  AgentSessionConfigOption,
  SessionUpdate,
  ToolCall,
  TurnUsage,
} from "@zeros/protocol/agent-events";
import { isContent, isToolContent } from "@zeros/protocol/agent-messages";
import { z } from "zod";

const text = z.string();
const choice = z.object({
  value: text,
  name: text,
  description: text.optional(),
});
const group = z.object({
  group: text,
  name: text.optional(),
  options: z.array(choice),
});
const option = z.object({
  id: text,
  name: text,
  description: text.optional(),
  category: text.optional(),
});
const optionSchema = z.discriminatedUnion("type", [
  option.extend({ type: z.literal("boolean"), currentValue: z.boolean() }),
  option.extend({
    type: z.literal("select"),
    currentValue: text,
    options: z.array(z.union([choice, group])),
  }),
]);

export function configOptions(value: unknown): AgentSessionConfigOption[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw): AgentSessionConfigOption[] => {
    const parsed = optionSchema.safeParse(raw);
    if (!parsed.success) return [];
    const item = parsed.data;
    if (item.type === "boolean") return [item];
    return [
      {
        ...item,
        options: item.options.flatMap((entry) =>
          "value" in entry
            ? [entry]
            : entry.options.map((c) => ({
                ...c,
                group: entry.name ?? entry.group,
              })),
        ),
      },
    ];
  });
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const kinds = z.enum([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
  "subagent",
  "task",
  "mcp",
]);
const statuses = z.enum(["pending", "in_progress", "completed", "failed"]);
const locations = z.array(
  z.object({ path: text, line: z.number().int().optional() }),
);
const commands = z.array(
  z.object({
    name: text,
    description: text,
    kind: z.enum(["command", "skill"]).optional().catch(undefined),
    input: z
      .object({ hint: text })
      .nullish()
      .transform((v) => v ?? undefined),
  }).transform(({ kind, ...command }) => kind ? { ...command, kind } : command),
);

export function toolFields(input: Record<string, unknown>): Partial<ToolCall> {
  const kind = kinds.safeParse(input.kind);
  const status = statuses.safeParse(input.status);
  const paths = locations.safeParse(input.locations);
  return {
    title: typeof input.title === "string" ? input.title : undefined,
    kind: kind.success ? kind.data : undefined,
    status: status.success ? status.data : undefined,
    locations: paths.success ? paths.data : undefined,
    content: Array.isArray(input.content)
      ? input.content.filter(isToolContent)
      : undefined,
    rawInput: input.rawInput,
    rawOutput: input.rawOutput,
  };
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export function turnUsage(
  input: unknown,
  outputPolicy?: "excludes-thought" | "includes-thought",
): TurnUsage | undefined {
  const value = record(input);
  const fresh = count(value.inputTokens);
  const read = count(value.cachedReadTokens);
  const write = count(value.cachedWriteTokens);
  const output = count(value.outputTokens);
  const reasoning = count(value.thoughtTokens);
  if ([fresh, read, write, output, reasoning].every((v) => v === undefined))
    return undefined;
  return {
    accountingVersion: 1,
    inputTokens:
      fresh === undefined ? undefined : fresh + (read ?? 0) + (write ?? 0),
    cacheReadTokens: read,
    cacheWriteTokens: write,
    outputTokens:
      output === undefined
        ? undefined
        : output + (outputPolicy === "excludes-thought" ? (reasoning ?? 0) : 0),
    reasoningTokens: reasoning,
  };
}

export function translateUpdate(
  value: Record<string, unknown>,
  seen: Set<string>,
  parentToolId?: string,
  turnId?: string,
): SessionUpdate | undefined {
  switch (value.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "user_message_chunk":
      if (isContent(value.content))
        return {
          sessionUpdate: value.sessionUpdate,
          content: value.content,
          parentToolId,
          messageId:
            typeof value.messageId === "string" ? value.messageId : undefined,
        };
      return;
    case "tool_call":
    case "tool_call_update": {
      if (typeof value.toolCallId !== "string") return;
      const toolCallId = value.toolCallId;
      const fields = toolFields(value);
      if (seen.has(toolCallId))
        return { ...fields, sessionUpdate: "tool_call_update", toolCallId };
      seen.add(toolCallId);
      return {
        ...fields,
        sessionUpdate: "tool_call",
        toolCallId,
        title: fields.title ?? "Tool",
        parentToolId,
      };
    }
    case "compaction_update": {
      if (typeof value.compactionId !== "string") return;
      const status = statuses.safeParse(value.status);
      if (!status.success) return;
      const toolCallId = JSON.stringify(["compaction", value.compactionId]);
      const content = Array.isArray(value.summary)
        ? value.summary
            .filter(isContent)
            .map((content) => ({ type: "content" as const, content }))
        : undefined;
      if (seen.has(toolCallId))
        return {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: status.data,
          content,
        };
      seen.add(toolCallId);
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        kind: "compaction",
        title: "Compacting context",
        status: status.data,
        content,
      };
    }
    case "plan": {
      const entries = z
        .array(
          z.object({
            content: text,
            status: z.enum(["pending", "in_progress", "completed"]),
            priority: text.optional(),
          }),
        )
        .safeParse(value.entries);
      if (!entries.success) return;
      const toolCallId = JSON.stringify(["acp-plan", parentToolId, turnId]);
      const rawInput = { acpPlan: true, todos: entries.data };
      if (seen.has(toolCallId))
        return { sessionUpdate: "tool_call_update", toolCallId, rawInput };
      seen.add(toolCallId);
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        parentToolId,
        kind: "task",
        title: "Plan",
        rawInput,
        status: "completed",
      };
    }
    case "usage_update": {
      const cost = record(value.cost);
      return {
        sessionUpdate: "usage_update",
        used: count(value.used),
        size: count(value.size),
        cost:
          cost.currency === "USD"
            ? { totalCostUsd: count(cost.amount) }
            : undefined,
      };
    }
    case "config_option_update":
      return {
        sessionUpdate: "session_config_options_update",
        configOptions: configOptions(value.configOptions),
      };
    case "available_commands_update": {
      const list = commands.safeParse(value.availableCommands);
      if (list.success)
        return {
          sessionUpdate: "available_commands_update",
          availableCommands: list.data,
        };
      return;
    }
    case "current_mode_update":
      if (typeof value.currentModeId === "string")
        return {
          sessionUpdate: "current_mode_update",
          currentModeId: value.currentModeId,
        };
      return;
    case "session_info_update":
      return {
        sessionUpdate: "session_info_update",
        title: typeof value.title === "string" ? value.title : undefined,
        updatedAt:
          typeof value.updatedAt === "string" ? value.updatedAt : undefined,
      };
  }
}
