import type { McpToolLike } from "./aggregate";

export type McpToolMode = "off" | "ask" | "allow";

/** A server's tool rules as the gateway applies them. Group defaults cover
 * tools without their own rule: `read` for tools whose server marks them
 * read-only (`annotations.readOnlyHint`), `write` for every other tool. */
export interface GatewayToolPermissions {
  defaults?: { read?: McpToolMode; write?: McpToolMode };
  tools?: Record<string, McpToolMode>;
}

const MODES: ReadonlySet<string> = new Set(["off", "ask", "allow"]);

/** The server says this tool only reads. Anything else can make changes. */
export function isReadOnlyTool(tool: McpToolLike): boolean {
  const annotations = tool.annotations;
  return typeof annotations === "object" && annotations !== null && (annotations as { readOnlyHint?: unknown }).readOnlyHint === true;
}

/** Off, Ask or Allow for one tool. `disabledTools` (the older list) is
 * always Off; then the tool's own rule; then its group default; Allow when
 * nothing is set. An unknown stored mode counts as Off. */
export function gatewayToolMode(
  backend: { disabledTools?: readonly string[]; toolPermissions?: GatewayToolPermissions },
  tool: McpToolLike,
): McpToolMode {
  if (backend.disabledTools?.includes(tool.name)) return "off";
  const tools = backend.toolPermissions?.tools;
  const own = tools && Object.hasOwn(tools, tool.name) ? tools[tool.name] : undefined;
  const mode = own ?? backend.toolPermissions?.defaults?.[isReadOnlyTool(tool) ? "read" : "write"] ?? "allow";
  return MODES.has(mode) ? mode : "off";
}

/** The control plane's stored form (`defaults.read_only` / `defaults.changes`). */
export function gatewayToolPermissionsFromCloud(permissions: {
  defaults?: { read_only?: McpToolMode; changes?: McpToolMode };
  tools?: Record<string, McpToolMode>;
} | undefined): GatewayToolPermissions | undefined {
  if (!permissions) return undefined;
  const defaults = {
    ...(permissions.defaults?.read_only ? { read: permissions.defaults.read_only } : {}),
    ...(permissions.defaults?.changes ? { write: permissions.defaults.changes } : {}),
  };
  const tools = permissions.tools && Object.keys(permissions.tools).length ? { ...permissions.tools } : undefined;
  if (!Object.keys(defaults).length && !tools) return undefined;
  return { ...(Object.keys(defaults).length ? { defaults } : {}), ...(tools ? { tools } : {}) };
}

/** The control plane's form, which Customize edits for every placement. */
export interface CloudToolPermissions {
  v: 1;
  defaults?: { read_only?: McpToolMode; changes?: McpToolMode };
  tools?: Record<string, McpToolMode>;
}

export function cloudToolPermissions(permissions: GatewayToolPermissions): CloudToolPermissions {
  const defaults = {
    ...(permissions.defaults?.read ? { read_only: permissions.defaults.read } : {}),
    ...(permissions.defaults?.write ? { changes: permissions.defaults.write } : {}),
  };
  const tools = permissions.tools && Object.keys(permissions.tools).length ? { ...permissions.tools } : undefined;
  return { v: 1, ...(Object.keys(defaults).length ? { defaults } : {}), ...(tools ? { tools } : {}) };
}

/** Rules `disabled_tools` can't show: a default other than Allow, Ask, an
 * Allow that overrides a default, or any rule on a command server. */
export function needsToolPermissions(transport: string, permissions: GatewayToolPermissions): boolean {
  if (Object.values(permissions.defaults ?? {}).some((mode) => mode !== undefined && mode !== "allow")) return true;
  const modes = Object.values(permissions.tools ?? {});
  return transport === "stdio" ? modes.some((mode) => mode !== "allow") : modes.some((mode) => mode !== "off");
}
