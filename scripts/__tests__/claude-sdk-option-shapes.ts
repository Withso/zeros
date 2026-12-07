import type { Options } from "@anthropic-ai/claude-agent-sdk";

function containsUnsendable(value: unknown, seen = new Set<unknown>()): string | null {
  if (typeof value === "function") return "a function";
  if (typeof value === "bigint") return "a BigInt";
  if (!value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  if ((value as { type?: unknown }).type === "sdk" || "instance" in value) return "an in-process SDK MCP server";
  for (const child of Object.values(value)) {
    const problem = containsUnsendable(child, seen);
    if (problem) return problem;
  }
  return null;
}

/** Shapes Claude Agent SDK 0.3.325+ refuses at query(), startup() or
 *  applyFlagSettings(). The fake query functions in tests skip that check. */
export function claudeSdkOptionProblems(options: Partial<Options>): string[] {
  const problems: string[] = [];
  for (const [event, matchers] of Object.entries(options.hooks ?? {})) {
    if (!Array.isArray(matchers)) { problems.push(`hooks.${event} is not an array`); continue; }
    matchers.forEach((matcher, index) => {
      if (!Array.isArray(matcher?.hooks)) problems.push(`hooks.${event}[${index}].hooks is not an array`);
      else if (matcher.hooks.some(hook => typeof hook !== "function")) problems.push(`hooks.${event}[${index}] has a non-function hook`);
    });
  }
  for (const [name, agent] of Object.entries(options.agents ?? {})) {
    const problem = containsUnsendable(agent);
    if (problem) problems.push(`agents.${name} carries ${problem}`);
  }
  const settings = (options as { settings?: unknown }).settings;
  if (settings && typeof settings === "object") {
    const problem = containsUnsendable(settings);
    if (problem) problems.push(`settings carries ${problem}`);
  }
  return problems;
}

/** A live settings update must survive the JSON control channel unchanged. */
export function claudeFlagSettingsProblems(settings: Record<string, unknown>): string[] {
  const problem = containsUnsendable(settings);
  if (problem) return [`flag settings carry ${problem}`];
  const roundTrip = JSON.parse(JSON.stringify(settings)) as unknown;
  const strip = (value: unknown): unknown => value && typeof value === "object"
    ? Array.isArray(value) ? value.map(strip)
      : Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined).map(([key, child]) => [key, strip(child)]))
    : value;
  return JSON.stringify(strip(settings)) === JSON.stringify(roundTrip) ? [] : ["flag settings change across JSON"];
}
