/** A Zeros server's native name ends with its id (driverMcpKey). */
const SERVER_KEY = /_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/;
const QUALIFIED = /^(?:MCP )?mcp__(.+?)__.+$/;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** The Zeros server a tool call names, by id: Codex's `server`, the cloud Cursor
 * driver's bare `providerIdentifier`, or Claude's and Cursor's qualified
 * `mcp__<server key>__<tool>`. Undefined for any other tool. */
export function mcpCallServerId(update: { title?: unknown; rawInput?: unknown }): string | undefined {
  const input = record(update.rawInput);
  const keys = [...[input.server, input.providerIdentifier].map(value => typeof value === "string" ? value : undefined),
    ...[input.toolName, input.providerIdentifier, update.title].map(value => typeof value === "string" ? QUALIFIED.exec(value.trim())?.[1] : undefined)];
  for (const key of keys) {
    const match = key ? SERVER_KEY.exec(key) : null;
    if (match) return match.slice(1).join("-");
  }
  return undefined;
}

/** The name a server's native key starts with, when Zeros no longer knows its configured name. */
export function mcpKeyName(update: { title?: unknown; rawInput?: unknown }, serverId: string): string | undefined {
  const input = record(update.rawInput), suffix = `_${serverId.replaceAll("-", "")}`;
  for (const value of [input.server, input.toolName, input.providerIdentifier, update.title]) {
    if (typeof value !== "string") continue;
    const key = QUALIFIED.exec(value.trim())?.[1] ?? value;
    if (key.endsWith(suffix) && key.length > suffix.length) return key.slice(0, -suffix.length).replaceAll("_", " ");
  }
  return undefined;
}
