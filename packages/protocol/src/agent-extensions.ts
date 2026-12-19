import { z } from "zod";

import { AGENT_PROVIDER_IDS, agentProvidersWith } from "./agent-providers";

export const EXTENSION_CATEGORIES = [
  "mcp",
  "skills",
  "plugins",
  "apps",
] as const;
const NATIVE_PROVIDERS = agentProvidersWith("nativeExtensions");
export const EXTENSION_PROVIDERS = ["zeros", ...NATIVE_PROVIDERS] as const;
export type ExtensionCategory = (typeof EXTENSION_CATEGORIES)[number];
export type ExtensionProvider = (typeof EXTENSION_PROVIDERS)[number];

export const extensionQuerySchema = z.object({
  category: z.enum(EXTENSION_CATEGORIES),
  provider: z.enum(EXTENSION_PROVIDERS),
  repoRoot: z.string().min(1).optional(),
  /** Read only the declarations on this computer: no provider process or
   * account inventory is started. Skill entries keep their instructions. */
  localOnly: z.boolean().optional(),
});
export type ExtensionQuery = z.infer<typeof extensionQuerySchema>;

export function extensionProviders(
  category: ExtensionCategory,
): readonly ExtensionProvider[] {
  return category === "mcp" || category === "skills"
    ? EXTENSION_PROVIDERS
    : NATIVE_PROVIDERS;
}

export interface ExtensionEntry {
  id: string;
  name: string;
  description: string;
  sourcePath: string;
  /** Discovery ownership, independent of an MCP server's network transport. */
  sourceId?: string;
  /** Configuration inventory is not proof a server is connected or callable. */
  status:
    | "available"
    | "configured"
    | "disabled"
    | "found"
    | "needs-auth"
    | "unavailable"
    /** A Zeros SKILL.md that can't be read or is too large; agents never
     * received it. */
    | "invalid";
  /** Provider-reported limitation or guidance; never raw server errors or credentials. */
  statusDetail?: string;
  components?: string[];
  body?: string;
  revision?: string;
  /** A Zeros skill agents still receive whose SKILL.md should be repaired,
   * such as front matter that isn't closed. Customize only. */
  warning?: string;
  /** Shipped with Zeros (`sourceId: "builtin"`): listed, never edited here. */
  readOnly?: boolean;
  /** A user Zeros skill used only in these repositories (their main
   * checkouts); absent means every repository. */
  usedIn?: string[];
}
export interface ExtensionSource {
  id: string;
  kind: "local" | "account" | "session";
  state:
    | "complete"
    | "partial"
    | "unsupported"
    | "needs-auth"
    | "requires-session";
  detail?: string;
}
export interface ExtensionInventory {
  /** Provider-reported display identity, distinct from the Zeros scope picker. */
  account?: { label: string };
  /** Opaque provider/account/session identity. Never a credential or email. */
  identity?: string;
  /** Completeness is per source: an unsupported account API is not an empty account. */
  sources?: ExtensionSource[];
  /** Missing entries cannot be interpreted as removal after a partial read. */
  partial?: boolean;
  entries: ExtensionEntry[];
  warnings: string[];
  note?: string;
}

export const zerosSkillSchema = z.object({
  name: z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9-]{0,63}$/,
      "Use lowercase letters, numbers, and hyphens.",
    ),
  description: z.string().trim().min(1).max(1000),
  body: z
    .string()
    .trim()
    .min(1)
    .max(64 * 1024),
});
export const saveZerosSkillSchema = zerosSkillSchema.extend({
  repoRoot: z.string().min(1).optional(),
  /** Compare-and-save prevents an editor from replacing a changed skill. */
  expectedRevision: z.string().nullable(),
});
export const removeZerosSkillSchema = z.object({
  repoRoot: z.string().min(1).optional(),
  name: zerosSkillSchema.shape.name,
  expectedRevision: z.string(),
});
/** Renames a skill of one library; refused when the new name is taken. */
export const renameZerosSkillSchema = z.object({
  repoRoot: z.string().min(1).optional(),
  name: zerosSkillSchema.shape.name,
  newName: zerosSkillSchema.shape.name,
  expectedRevision: z.string(),
});
/** Customize's Use switch: agents receive a skill of this library only while it is on. */
export const setZerosSkillEnabledSchema = z.object({
  repoRoot: z.string().min(1).optional(),
  name: zerosSkillSchema.shape.name,
  enabled: z.boolean(),
  /** A skill Zeros ships (zeros-design, zeros-local-cli), switched for this computer. */
  builtin: z.boolean().optional(),
});
/** Used in for a skill of the user library: these repositories only, or null for every repository. */
export const setZerosSkillUsedInSchema = z.object({
  name: zerosSkillSchema.shape.name,
  repoRoots: z.array(z.string().min(1).max(4096)).min(1).max(64).nullable(),
});
export type ZerosSkillInput = z.infer<typeof zerosSkillSchema>;

/** Credential-free view of connections in one admitted agent execution. Every
 * agent's chat lists the MCP servers Zeros gave it, also one that reports no
 * tools of its own (OpenCode, Antigravity). */
export const sessionToolQuerySchema = z
  .object({
    workspaceId: z.string().min(1).max(4096),
    agentId: z.enum(AGENT_PROVIDER_IDS),
    sessionId: z.string().min(1).max(256),
  })
  .strict();
export const sessionToolAuthSchema = sessionToolQuerySchema.extend({
  toolId: z.string().min(1).max(512),
});
export type SessionToolQuery = z.infer<typeof sessionToolQuerySchema>;
export const sessionToolsSnapshotSchema = z
  .object({
    state: z.enum(["ready", "pending", "partial", "unsupported"]),
    detail: z.string().max(1000).optional(),
    entries: z
      .array(
        z
          .object({
            id: z.string().min(1).max(512),
            name: z.string().min(1).max(512),
            status: z.enum(["connected", "connecting", "needs-auth", "error"]),
            canAuthenticate: z.boolean().optional(),
            detail: z.string().max(1000).optional(),
          })
          .strict(),
      )
      .max(1000),
  })
  .strict();
export type SessionToolsSnapshot = z.infer<typeof sessionToolsSnapshotSchema>;

export const SESSION_TOOL_GROUPS = ["plugins", "apps", "mcp"] as const;
export type SessionToolGroupKind = (typeof SESSION_TOOL_GROUPS)[number];

/** Scoped inventory entries are opt-in because older renderers parse statuses and fields strictly. */
export const sessionToolInventoryEntrySchema = z
  .object({
    id: z.string().min(1).max(512),
    name: z.string().min(1).max(512),
    status: z.enum([
      "connected",
      "connecting",
      "deferred",
      "needs-auth",
      "error",
      "available",
      "unavailable",
      "disabled",
      "enabled",
      "loaded",
      "unverified",
      // An MCP server Used in leaves out of this chat's repository (D45):
      // "Off for this repository". Only the repository operation sends it.
      "excluded",
    ]),
    detail: z.string().max(1000).optional(),
    canAuthenticate: z.boolean().optional(),
    environmentId: z.string().max(512).optional(),
    /** Local means provider files on this device, not registry or account inventory. */
    source: z.enum(["local"]).optional(),
    /** Tools a connected MCP server gave this chat. Only the counted
     * operation sends it; older renderers parse entries strictly. */
    toolCount: z.number().int().min(0).max(100_000).optional(),
    /** The name to show for a server that runs under a generated name beside
     * another of the same name, "Linear · Acme" or "Linear · This computer"
     * (D21, D49). Only the labeled operation sends it. */
    label: z.string().min(1).max(256).optional(),
  })
  .strict();
export type SessionToolInventoryEntry = z.infer<
  typeof sessionToolInventoryEntrySchema
>;

export const sessionToolGroupSchema = z
  .object({
    kind: z.enum(SESSION_TOOL_GROUPS),
    state: z.enum(["ready", "partial", "unsupported"]),
    detail: z.string().max(1000).optional(),
    entries: z.array(sessionToolInventoryEntrySchema).max(1000),
  })
  .strict();
export type SessionToolGroup = z.infer<typeof sessionToolGroupSchema>;
export const sessionToolsInventorySnapshotSchema =
  sessionToolsSnapshotSchema.extend({
    groups: z
      .array(sessionToolGroupSchema)
      .max(3)
      .refine(
        (groups) =>
          new Set(groups.map((group) => group.kind)).size === groups.length,
        "Duplicate tool inventory group",
      )
      .optional(),
  });
export type SessionToolsInventorySnapshot = z.infer<
  typeof sessionToolsInventorySnapshotSchema
>;

export const SCOPED_SESSION_INVENTORY_OP = "tools.session.scopedInventory";
/** The scoped inventory plus each MCP server's tool count. */
export const COUNTED_SESSION_INVENTORY_OP = "tools.session.countedInventory";
/** The counted inventory plus each MCP server's display label. */
export const LABELED_SESSION_INVENTORY_OP = "tools.session.labeledInventory";

/** The labeled inventory plus the MCP servers Used in leaves out of this
 * chat's repository, as `excluded` rows ("Off for this repository"). */
export const REPOSITORY_SESSION_INVENTORY_OP = "tools.session.repositoryInventory";

/** Rows for the MCP servers Used in leaves out of this chat's repository,
 * by name, after the rows the chat reports. A server the chat lists under
 * that name runs here, so it gets no row. */
export function withExcludedMcpServers<T extends SessionToolsInventorySnapshot>(
  snapshot: T,
  names: readonly string[] | undefined,
  id: (name: string) => string,
): T {
  if (!names?.length) return snapshot;
  const add = (entries: readonly SessionToolInventoryEntry[]): SessionToolInventoryEntry[] => {
    const listed = new Set(entries.map((entry) => entry.name.toLowerCase()));
    const rows: SessionToolInventoryEntry[] = [];
    for (const name of names) {
      const key = name.toLowerCase();
      if (listed.has(key) || !name) continue;
      listed.add(key);
      rows.push({ id: id(name).slice(0, 512), name: name.slice(0, 512), status: "excluded" });
    }
    return [...entries, ...rows].slice(0, 1000);
  };
  const mcp = sessionToolGroups(snapshot).find((group) => group.kind === "mcp")!;
  const own = snapshot.groups ?? [];
  return {
    ...snapshot,
    groups: own.some((group) => group.kind === "mcp")
      ? own.map((group) => group.kind === "mcp" ? { ...group, entries: add(group.entries) } : group)
      : [...own, { ...mcp, entries: add(mcp.entries) }],
  };
}

/** Clients of the labeled operation parse each entry strictly. */
export function labeledSessionToolInventory(
  snapshot: SessionToolsInventorySnapshot,
): SessionToolsInventorySnapshot {
  if (!snapshot.groups) return snapshot;
  return {
    ...snapshot,
    groups: snapshot.groups.map((group) => ({
      ...group,
      entries: group.entries.filter((entry) => entry.status !== "excluded"),
    })),
  };
}

/** U11: a cloud worker keeps each MCP server's output, masked and bounded,
 * for the person whose runs started it, and reads it with this operation. A
 * worker that does so says this capability when a client connects. */
export const MCP_SERVER_OUTPUT_CAPABILITY = "mcp-server-output-v1";
export const MCP_SERVER_OUTPUT_OP = "mcp.serverOutput";
export const mcpServerOutputRequestSchema = z.object({
  workspaceId: z.string().min(1).max(4096).optional(),
  serverId: z.uuid(),
});
export const mcpServerOutputSchema = z.object({
  lines: z.array(z.string().max(4096)).max(1000),
  updatedAt: z.string().max(64).nullable(),
}).strict();
export type McpServerOutput = z.infer<typeof mcpServerOutputSchema>;

/** Clients of the counted operation parse each entry strictly. */
export function countedSessionToolInventory(
  snapshot: SessionToolsInventorySnapshot,
): SessionToolsInventorySnapshot {
  if (!snapshot.groups) return snapshot;
  return {
    ...snapshot,
    groups: labeledSessionToolInventory(snapshot).groups!.map((group) => ({
      ...group,
      entries: group.entries.map(({ label: _label, ...entry }) => entry),
    })),
  };
}

/** Clients of the scoped operation parse each entry strictly. */
export function scopedSessionToolInventory(
  snapshot: SessionToolsInventorySnapshot,
): SessionToolsInventorySnapshot {
  if (!snapshot.groups) return snapshot;
  return {
    ...snapshot,
    groups: labeledSessionToolInventory(snapshot).groups!.map((group) => ({
      ...group,
      entries: group.entries.map(({ toolCount: _count, label: _label, ...entry }) => entry),
    })),
  };
}

/** Clients of the original grouped operation parse each entry strictly. */
export function legacySessionToolInventory(
  snapshot: SessionToolsInventorySnapshot,
): SessionToolsInventorySnapshot {
  if (!snapshot.groups) return snapshot;
  return {
    ...snapshot,
    groups: labeledSessionToolInventory(snapshot).groups!.map((group) => ({
      ...group,
      entries: group.entries.map(({ environmentId: _scope, toolCount: _count, label: _label, status, ...entry }) => ({
        ...entry,
        status: status === "deferred" ? "connecting" : status,
      })),
    })),
  };
}

/** Keep legacy MCP connections visible without interpreting unsupported groups as empty. */
export function sessionToolGroups(
  snapshot: SessionToolsInventorySnapshot,
): SessionToolGroup[] {
  return SESSION_TOOL_GROUPS.map(
    (kind) =>
      snapshot.groups?.find((group) => group.kind === kind) ??
      (kind === "mcp"
        ? {
            kind,
            state: snapshot.state === "ready" ? "ready" : "partial",
            entries: snapshot.entries,
            ...(snapshot.detail ? { detail: snapshot.detail } : {}),
          }
        : {
            kind,
            state: "unsupported",
            entries: [],
            detail: `This agent does not report ${kind} for this chat.`,
          }),
  );
}
