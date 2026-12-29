import { isDeepStrictEqual } from "node:util";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { DEFAULT_SETTINGS } from "./resolve";
import { RETIRED_BROWSER_KEYS, RETIRED_COMPUTER_USE_KEYS } from "./retired-agent-control";
import type { RawSettingsDoc } from "./schema";

export type SettingKind = "string" | "boolean" | "number" | "json";
export type StoredSettingsLayer = "user" | "repo-local" | "workspace-local";
/** Where a key belongs once account sync exists; today every user-layer row is stored for This Mac. */
export type SettingScope = "mac" | "account" | "repo" | "workspace";
export type SettingsPage =
  | "general"
  | "appearance"
  | "models"
  | "agents"
  | "git"
  | "github"
  | "browser"
  | "computer-use"
  | "simulators"
  | "customize"
  | "environment"
  | "repository"
  | "internal";

export interface SettingKey {
  key: string;
  path: readonly string[];
  kind: SettingKind;
  layers: readonly StoredSettingsLayer[];
  scope: SettingScope;
  page: SettingsPage;
  default?: unknown;
  deprecated?: true;
  /** Stored by Electron's main process, which never opens zeros.db; listed here so Settings can still find it. */
  owner?: "electron";
}

/** Residual document content without a registered row: unknown keys, wrong types and disallowed layers. */
export const EXTRA_ROW_KEY = "_extra";
/** Row keys starting with this prefix are store bookkeeping, never settings. */
export const INTERNAL_ROW_PREFIX = "_";
/** Editor and file-format bookkeeping that has no meaning outside a TOML file. */
export const NOT_STORED_TOP_LEVEL_KEYS: readonly string[] = ["$schema", "settings_version"];

const PERSONAL: readonly StoredSettingsLayer[] = ["user"];
const REPOSITORY: readonly StoredSettingsLayer[] = ["user", "repo-local", "workspace-local"];
const USER_AND_REPO: readonly StoredSettingsLayer[] = ["user", "repo-local"];

type Spec = [path: string, kind: SettingKind, layers: readonly StoredSettingsLayer[], scope: SettingScope, page: SettingsPage, deprecated?: true];

const SPECS: readonly Spec[] = [
  ["scripts.setup", "string", REPOSITORY, "repo", "repository"],
  ["scripts.run", "string", REPOSITORY, "repo", "repository"],
  ["scripts.run_actions", "json", REPOSITORY, "repo", "repository"],
  ["scripts.archive", "string", REPOSITORY, "repo", "repository"],
  ["scripts.archive_required", "boolean", REPOSITORY, "repo", "repository"],
  ["scripts.archive_timeout_seconds", "number", REPOSITORY, "repo", "repository"],
  ["scripts.run_mode", "string", REPOSITORY, "repo", "repository"],
  ["scripts.auto_run_after_setup", "boolean", REPOSITORY, "repo", "repository"],

  ["git.remote", "string", REPOSITORY, "repo", "git"],
  ["git.base_branch", "string", REPOSITORY, "repo", "git"],
  ["git.branch_prefix_type", "string", REPOSITORY, "account", "git"],
  ["git.branch_prefix", "string", REPOSITORY, "account", "git"],
  ["git.name_branch_from_first_message", "boolean", REPOSITORY, "account", "git"],
  ["git.delete_branch_on_archive", "boolean", REPOSITORY, "repo", "git"],
  ["git.archive_on_merge", "boolean", REPOSITORY, "repo", "git"],
  ["git.fetch_submodules", "boolean", REPOSITORY, "repo", "git"],

  ["prompts.general", "string", REPOSITORY, "repo", "repository"],
  ["prompts.code_review", "string", REPOSITORY, "repo", "repository"],
  ["prompts.create_pr", "string", REPOSITORY, "repo", "repository"],
  ["prompts.fix_errors", "string", REPOSITORY, "repo", "repository"],
  ["prompts.rename_branch", "string", REPOSITORY, "repo", "repository"],
  ["prompts.resolve_merge_conflicts", "string", REPOSITORY, "repo", "repository"],

  ["design.directory", "string", REPOSITORY, "repo", "repository"],
  ["design.directory_id", "string", REPOSITORY, "repo", "repository"],
  ["design.repository_style_builds", "boolean", REPOSITORY, "repo", "repository"],
  ["design.style_builds", "json", REPOSITORY, "repo", "repository"],
  ["design.isolation", "json", REPOSITORY, "repo", "repository", true],

  ["models.default", "string", PERSONAL, "account", "models"],
  ["models.default_agent", "string", PERSONAL, "account", "models"],
  ["models.review", "string", REPOSITORY, "account", "models"],
  ["models.review_effort", "string", REPOSITORY, "account", "models"],
  ["models.review_fast", "boolean", REPOSITORY, "account", "models"],
  ["models.default_fast_mode", "boolean", PERSONAL, "account", "models"],
  ["models.default_plan_mode", "boolean", PERSONAL, "account", "models"],
  ["models.favorites", "json", PERSONAL, "account", "models"],
  ["models.model_preferences", "json", PERSONAL, "account", "models"],
  ["models.permission_preferences", "json", PERSONAL, "account", "models"],
  ["models.chat_title_model", "string", PERSONAL, "account", "models", true],
  ["models.claude_code.default_effort_level", "string", PERSONAL, "account", "models"],
  ["models.claude_code.fallback_model", "string", PERSONAL, "account", "models", true],
  ["models.claude_code.budget_cap_usd", "number", PERSONAL, "account", "models", true],
  ["models.claude_code.idle_timeout_minutes", "number", PERSONAL, "account", "models"],
  ["models.claude_code.auto_memory_enabled", "boolean", PERSONAL, "account", "models"],
  ["models.claude_code.idle_compaction_enabled", "boolean", PERSONAL, "account", "models"],
  ["models.claude_code.output_style", "string", PERSONAL, "account", "models"],
  ["models.claude_code.auto_compact_window", "number", PERSONAL, "account", "models"],
  ["models.codex.default_thinking_level", "string", PERSONAL, "account", "models"],

  ["workspaces.path", "string", USER_AND_REPO, "mac", "general"],

  ["browser.enabled", "boolean", PERSONAL, "account", "browser"],
  ["browser.claude_enabled", "boolean", PERSONAL, "mac", "browser"],
  ["browser.auto_open", "boolean", PERSONAL, "account", "browser"],
  ...RETIRED_BROWSER_KEYS.map((key): Spec => [`browser.${key}`, "json", PERSONAL, "account", "browser", true]),

  ["computer_use.enabled", "boolean", PERSONAL, "account", "computer-use"],
  ["computer_use.show_agent_cursor", "boolean", PERSONAL, "account", "computer-use"],
  ["computer_use.blocked_apps", "json", PERSONAL, "account", "computer-use"],
  ...RETIRED_COMPUTER_USE_KEYS.map((key): Spec => [`computer_use.${key}`, "json", PERSONAL, "account", "computer-use", true]),

  ["simulators.enabled", "boolean", PERSONAL, "mac", "simulators"],
  ["simulators.idle_shutdown", "string", PERSONAL, "mac", "simulators"],
  ["simulators.show_agent_touches", "boolean", PERSONAL, "mac", "simulators"],

  ["github.auth_method", "string", PERSONAL, "mac", "github"],
  ["github.disconnected_at", "string", PERSONAL, "mac", "github"],
  ["github.agent_credentials", "string", PERSONAL, "mac", "github"],

  ["providers", "json", PERSONAL, "mac", "agents"],
  ["env", "json", PERSONAL, "mac", "environment"],
  ["env_files", "json", PERSONAL, "mac", "environment"],
  ["file_include_globs", "json", USER_AND_REPO, "repo", "repository"],
  ["mcp.servers", "json", REPOSITORY, "account", "customize"],
  ["tool_approvals_enabled", "boolean", PERSONAL, "mac", "agents"],

  ["preferences.appearance", "json", PERSONAL, "mac", "appearance"],
  ["preferences.experimental", "json", PERSONAL, "account", "general"],
  ["preferences.show_hidden_workspaces", "boolean", PERSONAL, "account", "general"],
  ["preferences.follow_up_behavior", "string", PERSONAL, "account", "general"],
  ["preferences.send_key", "string", PERSONAL, "account", "general"],
  ["preferences.restart_automatically_on_update", "boolean", PERSONAL, "mac", "general"],
  ["preferences.show_in_between_messages", "boolean", PERSONAL, "account", "general"],
  ["preferences.show_all_steps", "boolean", PERSONAL, "account", "general"],
  ["preferences.resume_at_limit_reset", "boolean", PERSONAL, "account", "general"],
  ["preferences.terminal_scrollback_bytes", "number", PERSONAL, "mac", "general"],
  ["preferences.wait_for_all_checks", "boolean", PERSONAL, "account", "git"],
  ["preferences.delete_branch_after_merge", "boolean", PERSONAL, "account", "git"],
  ["preferences.auto_merge_when_ready", "boolean", PERSONAL, "account", "git"],
  ["preferences.internal", "json", PERSONAL, "account", "internal"],
  ["preferences.enabled_agents", "json", PERSONAL, "account", "agents"],
  ["preferences.terminal_agents", "json", PERSONAL, "mac", "agents"],
  ["preferences.default_terminal_agent", "string", PERSONAL, "mac", "agents"],
  ["preferences.removed_terminal_agents", "json", PERSONAL, "mac", "agents"],
  ["preferences.analytics_opt_out", "boolean", PERSONAL, "account", "general"],
  ["preferences.analytics_notice_seen", "boolean", PERSONAL, "account", "general"],
  ["preferences.code_font", "json", PERSONAL, "mac", "appearance"],
  ["preferences.color_theme", "json", PERSONAL, "mac", "appearance"],
  ["preferences.model_favorites", "json", PERSONAL, "mac", "models"],

  // Renderer sync markers: losing them would re-seed preferences from stale localStorage.
  ["preferences_version", "number", PERSONAL, "mac", "internal"],
  ["agent_preferences_version", "number", PERSONAL, "mac", "internal"],
  ["settings_migration_notes", "json", ["repo-local", "workspace-local"], "repo", "internal"],
];

/**
 * Settings that have no screen yet (D62), per layer: zeros.db does not hold a key in the layers listed for it. Like
 * MCP servers and literal env values, the TOML file of that layer (settings.toml, the repository's or the workspace's
 * personal file) stays its live source, read on every resolve and written by `settings.write`, so a person keeps
 * editing it there. A screen writes one layer: Repository settings write the repository layer, Git defaults write
 * `git.branch_prefix*` and `git.name_branch_from_first_message` in the user layer, the Design directory menu writes `design.directory*` in the workspace layer
 * (and Design's adopt, rename and remove in the repository layer), and the personal panels and preference syncs write
 * their user-layer keys. Every other key/layer pair is listed. A key/layer leaves the list when it gets a screen; its
 * file value is then imported once like every other setting. Internal, Electron-owned and deprecated keys are never
 * listed, and `mcp.servers` and `env` keep their own rules.
 */
export const FILE_HELD_UNTIL_SCREEN: Readonly<Record<string, readonly StoredSettingsLayer[]>> = {
  "scripts.setup": ["user", "workspace-local"],
  "scripts.run": ["user", "workspace-local"],
  "scripts.run_actions": ["user", "workspace-local"],
  "scripts.archive": ["user", "workspace-local"],
  "scripts.archive_required": ["user", "repo-local", "workspace-local"],
  "scripts.archive_timeout_seconds": ["user", "repo-local", "workspace-local"],
  "scripts.run_mode": ["user", "workspace-local"],
  "scripts.auto_run_after_setup": ["user", "workspace-local"],

  "git.remote": ["user", "workspace-local"],
  "git.base_branch": ["user", "workspace-local"],
  "git.branch_prefix_type": ["repo-local", "workspace-local"],
  "git.branch_prefix": ["repo-local", "workspace-local"],
  "git.name_branch_from_first_message": ["repo-local", "workspace-local"],
  "git.delete_branch_on_archive": ["user", "workspace-local"],
  "git.archive_on_merge": ["user", "workspace-local"],
  "git.fetch_submodules": ["user", "workspace-local"],

  "prompts.general": ["user", "workspace-local"],
  "prompts.code_review": ["user", "repo-local", "workspace-local"],
  "prompts.create_pr": ["user", "repo-local", "workspace-local"],
  "prompts.fix_errors": ["user", "repo-local", "workspace-local"],
  "prompts.rename_branch": ["user", "repo-local", "workspace-local"],
  "prompts.resolve_merge_conflicts": ["user", "repo-local", "workspace-local"],

  "design.directory": ["user"],
  "design.directory_id": ["user"],
  "design.repository_style_builds": ["user", "repo-local", "workspace-local"],
  "design.style_builds": ["user", "repo-local", "workspace-local"],

  "models.review": ["user", "workspace-local"],
  "models.review_effort": ["user", "workspace-local"],
  "models.review_fast": ["user", "workspace-local"],
  "workspaces.path": ["user"],
  "env_files": ["user"],
  "file_include_globs": ["user"],
  "tool_approvals_enabled": ["user"],
};

function lookupDefault(path: readonly string[]): unknown {
  let node: unknown = DEFAULT_SETTINGS;
  for (const part of path) {
    if (!isPlainObject(node) || !Object.hasOwn(node, part)) return undefined;
    node = node[part];
  }
  return node;
}

export const SETTINGS_REGISTRY: readonly SettingKey[] = SPECS.map(([dotted, kind, layers, scope, page, deprecated]) => {
  const path = dotted.split(".");
  const fallback = lookupDefault(path);
  return {
    key: path.join("_"),
    path,
    kind,
    layers,
    scope,
    page,
    ...(fallback !== undefined ? { default: fallback } : {}),
    ...(deprecated ? { deprecated } : {}),
    ...(path[0] === "github" ? { owner: "electron" as const } : {}),
  };
});

const BY_KEY = new Map(SETTINGS_REGISTRY.map((entry) => [entry.key, entry]));

const FILE_HELD_PATHS: Readonly<Record<StoredSettingsLayer, ReadonlyArray<readonly string[]>>> = (() => {
  const out: Record<StoredSettingsLayer, Array<readonly string[]>> = { user: [], "repo-local": [], "workspace-local": [] };
  for (const [dotted, layers] of Object.entries(FILE_HELD_UNTIL_SCREEN)) {
    const entry = SETTINGS_REGISTRY.find((candidate) => candidate.path.join(".") === dotted);
    if (!entry) throw new Error(`FILE_HELD_UNTIL_SCREEN names an unregistered setting: ${dotted}`);
    for (const layer of layers) {
      if (!entry.layers.includes(layer)) throw new Error(`FILE_HELD_UNTIL_SCREEN names ${dotted} in a layer it is not stored in: ${layer}`);
      out[layer].push(entry.path);
    }
  }
  return out;
})();

/** The values of `doc` that live in its `layer` file because they have no screen there yet; empty when it has none. */
export function settingsHeldUntilScreen(doc: RawSettingsDoc, layer: StoredSettingsLayer): RawSettingsDoc {
  const out: RawSettingsDoc = {};
  for (const path of FILE_HELD_PATHS[layer]) {
    const value = readPath(doc, path);
    if (value === undefined || value === null) continue;
    writePath(out, path, cloneSettingsValue(value, false));
  }
  return out;
}

/** `doc` without the values that have no screen yet in `layer`, for zeros.db. */
export function withoutSettingsHeldUntilScreen(doc: RawSettingsDoc, layer: StoredSettingsLayer): RawSettingsDoc {
  const out = cloneSettingsDoc(doc);
  for (const path of FILE_HELD_PATHS[layer]) if (readPath(out, path) !== undefined) removePath(out, path);
  return out;
}

/**
 * `stored` with every value that has no screen yet in `layer` taken from `file` alone: a copy zeros.db kept from an
 * earlier import is ignored, so removing a value from the file removes it.
 */
export function withSettingsHeldUntilScreen(stored: RawSettingsDoc, file: RawSettingsDoc, layer: StoredSettingsLayer): RawSettingsDoc {
  const out = withoutSettingsHeldUntilScreen(stored, layer);
  for (const path of FILE_HELD_PATHS[layer]) {
    const value = readPath(file, path);
    if (value !== undefined && value !== null) writePath(out, path, cloneSettingsValue(value, false));
  }
  return out;
}

/**
 * A file patch turning `before`'s values that have no screen yet in `layer` into `after`'s; null when they are the same.
 * A removed value is a `null` leaf; a table value is replaced, not merged, so its removed keys go too.
 */
export function settingsHeldUntilScreenPatch(
  before: RawSettingsDoc,
  after: RawSettingsDoc,
  layer: StoredSettingsLayer,
): RawSettingsDoc | null {
  const patch: RawSettingsDoc = {};
  let changed = false;
  for (const path of FILE_HELD_PATHS[layer]) {
    const from = readPath(before, path) ?? null;
    const to = readPath(after, path) ?? null;
    if (isDeepStrictEqual(from, to)) continue;
    writePath(patch, path, replacementPatch(from, to));
    changed = true;
  }
  return changed ? patch : null;
}

function replacementPatch(previous: unknown, next: unknown): unknown {
  if (!isPlainObject(next)) return cloneSettingsValue(next, false);
  const old = isPlainObject(previous) ? previous : {};
  const out: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
    if (DANGEROUS_KEYS.has(key)) continue;
    out[key] = Object.hasOwn(next, key) ? replacementPatch(old[key], next[key]) : null;
  }
  // A table that was not one before replaces the old value wholesale.
  return isPlainObject(previous) ? out : cloneSettingsValue(next, false);
}

/** Set a leaf, creating the tables on its path; a non-table in the way is replaced. */
function writePath(doc: RawSettingsDoc, path: readonly string[], value: unknown): void {
  let node: Record<string, unknown> = doc;
  for (const part of path.slice(0, -1)) {
    if (!isPlainObject(node[part])) node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  node[path[path.length - 1]!] = value;
}

export function settingKey(key: string): SettingKey | undefined {
  return BY_KEY.get(key);
}

/** Rows a layer write may replace or delete; rows from a newer build stay untouched. */
export function isManagedRowKey(key: string): boolean {
  return key === EXTRA_ROW_KEY || BY_KEY.has(key);
}

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Copies tables into ordinary objects, dropping keys every settings reader already ignores. */
function cloneSettingsValue(value: unknown, dropNull: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => cloneSettingsValue(item, false));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(key) || child === undefined) continue;
    if (dropNull && child === null) continue;
    out[key] = cloneSettingsValue(child, dropNull);
  }
  return out;
}

export function cloneSettingsDoc(doc: RawSettingsDoc): RawSettingsDoc {
  return cloneSettingsValue(doc, true) as RawSettingsDoc;
}

/** A JSON row must decode to the same value; anything else round-trips through the TOML residual. */
function isJsonExact(value: unknown): boolean {
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (Array.isArray(value)) return value.every(isJsonExact);
  if (isPlainObject(value)) return Object.values(value).every(isJsonExact);
  return false;
}

function encodeValue(kind: SettingKind, value: unknown): string | undefined {
  switch (kind) {
    case "string":
      return typeof value === "string" ? value : undefined;
    case "boolean":
      return typeof value === "boolean" ? String(value) : undefined;
    case "number":
      return typeof value === "number" && isJsonExact(value) ? JSON.stringify(value) : undefined;
    case "json":
      return isJsonExact(value) ? JSON.stringify(value) : undefined;
  }
}

function decodeValue(kind: SettingKind, text: string): unknown {
  if (kind === "string") return text;
  const value: unknown = JSON.parse(text);
  if (kind === "boolean" && typeof value !== "boolean") throw new Error("expected a boolean");
  if (kind === "number" && typeof value !== "number") throw new Error("expected a number");
  return value;
}

function encodeExtra(residual: RawSettingsDoc): string {
  try {
    // TOML keeps dates, inf/nan and integer formatting that JSON cannot.
    return JSON.stringify({ toml: stringifyToml(residual) });
  } catch {
    // Values TOML cannot hold (nested nulls from a JSON patch) fall back to JSON.
  }
  return JSON.stringify({ json: residual });
}

function decodeExtra(text: string): RawSettingsDoc {
  const envelope = JSON.parse(text) as { toml?: unknown; json?: unknown };
  if (typeof envelope.toml === "string") return cloneSettingsDoc(parseToml(envelope.toml) as RawSettingsDoc);
  if (isPlainObject(envelope.json)) return cloneSettingsDoc(envelope.json);
  throw new Error("unrecognized residual encoding");
}

function readPath(doc: RawSettingsDoc, path: readonly string[]): unknown {
  let node: unknown = doc;
  for (const part of path) {
    if (!isPlainObject(node) || !Object.hasOwn(node, part)) return undefined;
    node = node[part];
  }
  return node;
}

/** Remove a leaf and the tables it alone kept alive; rowsToDoc recreates them, while tables that were already empty stay. */
function removePath(doc: RawSettingsDoc, path: readonly string[]): void {
  const parents: Array<Record<string, unknown>> = [];
  let node: Record<string, unknown> = doc;
  for (const part of path.slice(0, -1)) {
    parents.push(node);
    node = node[part] as Record<string, unknown>;
  }
  delete node[path[path.length - 1]!];
  for (let depth = parents.length - 1; depth >= 0; depth -= 1) {
    const parent = parents[depth]!;
    const key = path[depth]!;
    if (Object.keys(parent[key] as object).length > 0) break;
    delete parent[key];
  }
}

/** Registered values become typed rows; everything else, including values of the wrong type or layer, goes to one residual row. */
export function docToRows(layer: StoredSettingsLayer, doc: RawSettingsDoc): Map<string, string> {
  const residual = cloneSettingsDoc(doc);
  for (const key of NOT_STORED_TOP_LEVEL_KEYS) delete residual[key];
  const rows = new Map<string, string>();
  for (const entry of SETTINGS_REGISTRY) {
    if (!entry.layers.includes(layer)) continue;
    const value = readPath(residual, entry.path);
    if (value === undefined) continue;
    const encoded = encodeValue(entry.kind, value);
    if (encoded === undefined) continue;
    rows.set(entry.key, encoded);
    removePath(residual, entry.path);
  }
  if (Object.keys(residual).length > 0) rows.set(EXTRA_ROW_KEY, encodeExtra(residual));
  return rows;
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function mergeResidual(target: Record<string, unknown>, residual: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(residual)) {
    if (UNSAFE_KEYS.has(key)) continue;
    if (isPlainObject(value) && isPlainObject(target[key])) mergeResidual(target[key], value);
    else if (!Object.hasOwn(target, key)) target[key] = value;
  }
}

export interface RowsToDocResult {
  doc: RawSettingsDoc;
  warnings: string[];
}

/**
 * A row that cannot be placed is reported, never thrown, so one bad row cannot hide a layer.
 * `updatedAt` lets a residual value written by an older build that did not know the key win over the stale typed row.
 */
export function rowsToDoc(
  rows: Iterable<readonly [key: string, value: string]>,
  updatedAt?: ReadonlyMap<string, string>,
): RowsToDocResult {
  const doc: RawSettingsDoc = {};
  const warnings: string[] = [];
  let residual: RawSettingsDoc | null = null;
  const placed = new Map<string, string>(rows);
  for (const entry of SETTINGS_REGISTRY) {
    const text = placed.get(entry.key);
    if (text === undefined) continue;
    let value: unknown;
    try {
      value = decodeValue(entry.kind, text);
    } catch (error) {
      warnings.push(`${entry.path.join(".")}: stored value is unreadable and was ignored (${(error as Error).message})`);
      continue;
    }
    let node: Record<string, unknown> = doc;
    let blocked = false;
    for (const part of entry.path.slice(0, -1)) {
      if (!Object.hasOwn(node, part)) node[part] = {};
      const next = node[part];
      if (!isPlainObject(next)) {
        blocked = true;
        break;
      }
      node = next;
    }
    if (blocked) {
      warnings.push(`${entry.path.join(".")}: stored value conflicts with its parent and was ignored`);
      continue;
    }
    node[entry.path[entry.path.length - 1]!] = value;
  }
  const extra = placed.get(EXTRA_ROW_KEY);
  if (extra !== undefined) {
    try {
      residual = decodeExtra(extra);
    } catch (error) {
      warnings.push(`unregistered settings are unreadable and were ignored (${(error as Error).message})`);
    }
  }
  if (residual) {
    const extraAt = updatedAt?.get(EXTRA_ROW_KEY);
    for (const entry of SETTINGS_REGISTRY) {
      const typedAt = updatedAt?.get(entry.key);
      if (extraAt === undefined || typedAt === undefined || typedAt >= extraAt) continue;
      const newer = readPath(residual, entry.path);
      if (newer === undefined || readPath(doc, entry.path) === undefined) continue;
      // The typed value was placed, so every parent table on its path exists.
      const parent = readPath(doc, entry.path.slice(0, -1)) as Record<string, unknown>;
      parent[entry.path[entry.path.length - 1]!] = newer;
    }
    mergeResidual(doc, residual);
  }
  return { doc, warnings };
}
