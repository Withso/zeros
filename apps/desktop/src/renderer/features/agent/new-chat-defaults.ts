import type { ChatSpeed } from "@zeros/protocol/codex-service-tiers";
// ──────────────────────────────────────────────────────────
// new-chat-defaults — what a freshly created chat is born with
// ──────────────────────────────────────────────────────────
//
// One atomic default-model identity drives the agent + model for a new chat.
// With no user choice, connected agents resolve in Claude → Codex → Cursor
// order and each family uses its catalog fallback (Opus 5.5 / GPT-6.1 Sol /
// Grok 4.7). Exactly one model is starred across the whole picker.
//
// Effort and Fast are remembered by exact family + model (never globally or
// per family). Permission mode is remembered as an exact native id per agent
// family; the global plan default remains an explicit higher-priority override.
// This module exposes `newChatBornDefaults()` —
// the single source of truth every spawn path calls to stamp a fresh
// ChatThread, so the paths can never drift (they used to hardcode
// conflicting effort: "high" vs "medium").
//
// Persistence + pub/sub mirror model-favorites.ts / default-agent.ts:
// getSetting/setSetting (read synchronously at spawn time, which is why
// this lives in localStorage and not the async settings.toml bridge) and a
// small bus so every open ModelPill / settings surface re-renders in sync.
// No React components are exported, so importers stay Fast-Refresh-safe.
// ──────────────────────────────────────────────────────────

import { useCallback, useEffect, useState } from "react";

import { getSetting, setSetting } from "../../platform/settings";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import type { InitializeResponse } from "../../platform/bridge/agent-events";
import { legacySelectedModel } from "./legacy-default-models";
import { queueAgentPreferenceChanges } from "../../platform/agent-preferences";
import {
  getDefaultAgentId,
  setDefaultAgentId,
} from "../settings/default-agent";
import {
  agentFamily,
  curatedLegacyFavorites,
  defaultFavoriteModelFor,
  familyForModelValue,
  modelsForAgent,
  nativeModeIdForPosture,
  permissionForAgentMode,
  soleLegacyFavoriteFamily,
} from "./model-catalog";
import {
  effectiveFavoriteModel,
  getFavoriteSelection,
  setFavoriteModel,
} from "./model-favorites";
import {
  hasModelPreferenceStorage,
  replaceModelPreferences,
  resolveModelConfiguration,
  serializeModelPreferences,
  setModelPreference,
  type PersistedModelPreference,
} from "./model-preferences";
import {
  replacePermissionPreferences,
  resolvePermissionConfiguration,
  serializePermissionPreferences,
  setPermissionPreference,
} from "./permission-preferences";
import {
  DEFAULT_CLAUDE_AUTO_MEMORY_ENABLED,
  DEFAULT_CLAUDE_IDLE_COMPACTION_ENABLED,
  DEFAULT_CLAUDE_IDLE_TIMEOUT_MINUTES,
  getClaudeAutoCompactWindow,
  getClaudeAutoMemoryEnabled,
  getClaudeIdleCompactionEnabled,
  getClaudeIdleTimeoutMinutes,
  getClaudeOutputStyle,
  isClaudeIdleTimeoutMinutes,
  setClaudeAutoCompactWindow,
  setClaudeAutoMemoryEnabled,
  setClaudeIdleCompactionEnabled,
  setClaudeIdleTimeoutMinutes,
  setClaudeOutputStyle,
} from "./reliability-settings";
import { DEFAULT_CLAUDE_OUTPUT_STYLE, isClaudeOutputStyle } from "@zeros/protocol/claude-output-style";
import { isClaudeAutoCompactWindow } from "@zeros/protocol/context-usage";
import type { ChatEffort, ChatPermissionMode } from "../../state/store";

/** Legacy per-family effort cache. It is read once to migrate the selected
 * default model, then exact-model records become authoritative. */
const DEFAULT_EFFORT_KEY = "default-effort-by-family";
/** Start new chats in plan mode (global, all agents). */
const DEFAULT_PLAN_KEY = "default-plan-mode";
/** Legacy global Fast cache, retained only as a migration input. */
const DEFAULT_FAST_KEY = "default-fast-mode";

type EffortMap = Record<string, ChatEffort>;

function readEffortMap(): EffortMap {
  const raw = getSetting<EffortMap | null>(DEFAULT_EFFORT_KEY, null);
  return raw && typeof raw === "object" ? raw : {};
}

/** Whether new chats start in plan mode. */
export function getDefaultPlanMode(): boolean {
  return getSetting<boolean>(DEFAULT_PLAN_KEY, false) === true;
}
export function setDefaultPlanMode(on: boolean): void {
  setSetting(DEFAULT_PLAN_KEY, on);
  notify();
  mirrorModelsToSettings();
}

/** Legacy global Fast preference. New behavior resolves Fast per model. */
function getDefaultFastMode(): boolean {
  return getSetting<boolean>(DEFAULT_FAST_KEY, false) === true;
}

/** Persist a user's effort/Fast choice for one exact model and mirror it to the
 * durable user settings file. All interactive surfaces route through here. */
export function rememberModelConfiguration(
  agentId: string | null | undefined,
  model: string | null | undefined,
  next: Partial<{ effort: ChatEffort; fast: boolean; speed?: ChatSpeed; context?: string }>,
  initialize: InitializeResponse | null = null,
): void {
  const exactModel = model ?? effectiveFavoriteModel(agentId);
  migrateLegacyConfigurationFor(agentId ?? null, exactModel);
  setModelPreference(agentId, exactModel, next, initialize);
  notify();
  mirrorModelsToSettings();
}

/** Persist one exact native permission mode for this agent family and mirror it
 * into the durable user settings file. Every user-driven permission surface
 * routes through here so future chats restore the same choice.
 *
 * EXCEPT the danger posture (Claude `bypass`, Codex `full-access`, Cursor
 * `agent`), which stays with the chat that asked for it. Those modes turn off
 * the prompts standing between an agent and the machine, so letting one chat's
 * escape hatch become the birth posture of every later chat — indefinitely,
 * across every workspace, behind an icon-only pill that shows no label until
 * hovered — is a much bigger promise than the click made. The chat still
 * switches; only the durable default is left on its last non-danger value. A
 * user who genuinely wants that default can still write it in settings.toml,
 * where it is an explicit, visible choice rather than a side effect.
 *
 * Plan stays with its chat too: an agent that may change nothing in every later
 * chat is no choice that somebody made by planning once. "Start in plan mode"
 * in Settings is that choice. */
export function rememberPermissionMode(
  agentId: string | null | undefined,
  modeId: string | null | undefined,
): void {
  if (modeId && ["danger", "plan"].includes(permissionForAgentMode(modeId, agentId ?? null))) return;
  setPermissionPreference(agentId, modeId);
  notify();
  mirrorModelsToSettings();
}

/** Move the one global default-model star (agent + model atomically) and mirror
 * the change into settings.toml. Null keeps the agent and restores its catalog
 * fallback. */
export function starFavoriteModel(
  agentId: string | null | undefined,
  modelValue: string | null,
): void {
  if (!agentId) return;
  setFavoriteModel(agentId, modelValue);
  mirrorModelsToSettings();
}

/** One-time localStorage migration. The old family effort + global Fast values
 * cannot truthfully describe every model, so preserve them only on the model
 * each family had selected before the birth policy changed. Other models use
 * their catalog effort/Fast-off, without inheriting those old choices.
 *
 * EVERY family migrates in this single pass. The marker written below makes this
 * a permanent no-op and the clear drops the whole legacy map, so a family left
 * for "its own turn" would never get one: migrating Codex first used to erase a
 * Claude Max the user had set, silently reopening every Claude chat at High. */
function migrateLegacyConfigurationFor(
  agentId: string | null,
  model: string | null,
): void {
  if (!agentId || !model || hasModelPreferenceStorage()) return;
  const family = agentFamily(agentId);
  const legacyModel = legacySelectedModel(agentId);
  const legacyEfforts = readEffortMap();
  const legacyFast = getDefaultFastMode();
  const records: PersistedModelPreference[] = Object.entries(
    legacyEfforts,
  ).flatMap(([owner, effort]) => {
    if (!isEffort(effort)) return [];
    const target = legacySelectedModel(owner);
    return target ? [{ agent: owner, model: target, effort }] : [];
  });
  // The global flag describes this family's prior selection, never a new
  // catalog default. Exact-model Fast memory remains authoritative afterward.
  if (legacyFast && legacyModel) {
    const own = records.find(
      (record) => record.agent === family && record.model === legacyModel,
    );
    if (own) own.fast = true;
    else records.push({ agent: family, model: legacyModel, fast: true });
  }
  // An absence of local legacy values is not proof that migration is done:
  // settings.toml hydrates asynchronously and may still contain the durable
  // legacy copy. Writing an empty marker here would mask that later source.
  if (records.length === 0) return;
  replaceModelPreferences(records);
  // Clear only after the new marker demonstrably landed. This prevents old
  // fields from repeatedly re-triggering migration while preserving them if
  // localStorage rejected the write.
  if (hasModelPreferenceStorage()) {
    setSetting(DEFAULT_EFFORT_KEY, {});
    setSetting(DEFAULT_FAST_KEY, false);
  }
}

function legacyMigrationAgentId(): string | null {
  const explicit = getDefaultAgentId();
  if (explicit) return explicit;
  const effort = readEffortMap();
  // Before provider-priority defaults, an unset agent meant Claude. Preserve
  // that historical selected-model meaning; a Codex-only effort slot still
  // identifies Codex unambiguously.
  if (isEffort(effort.claude) || getDefaultFastMode()) return "claude";
  if (isEffort(effort.codex)) return "codex";
  return null;
}

/** Pure model resolution shared by births, the catalog star and Settings. */
export function modelForNewChat(agentId: string | null): string | null {
  return effectiveFavoriteModel(agentId);
}

/** The Plan mode a new chat in `folder` starts in when the Settings "Start in
 *  plan mode" switch is on and the agent offers Plan there, else null. Cloud
 *  Codex offers Plan (read-only); Local Codex's composer has no Plan row, so it
 *  keeps its remembered mode. */
export function defaultPlanPermission(
  agentId: string | null,
  folder?: string | null,
): { permissionMode: "plan"; lastModeId: string | undefined } | null {
  if (!getDefaultPlanMode()) return null;
  if (agentFamily(agentId) === "codex" && !isCloudWorkspace(folder)) return null;
  return {
    permissionMode: "plan",
    lastModeId: nativeModeIdForPosture(agentId, "plan") ?? undefined,
  };
}

/** The fields a brand-new chat for `agentId` in `folder` is born with — the
 *  single source of truth shared by every spawn path (new workspace, "+" →
 *  Chat, ⌘T). Effort/Fast restore this exact model's last user choice. */
export function newChatBornDefaults(agentId: string | null, folder?: string | null): {
  model: string | null;
  effort: ChatEffort;
  permissionMode: ChatPermissionMode;
  lastModeId?: string;
  fast: boolean;
  speed?: ChatSpeed;
} {
  const model = modelForNewChat(agentId);
  migrateLegacyConfigurationFor(agentId, model);
  const { effort, fast, speed } = resolveModelConfiguration(agentId, model, null);
  // Default exact native modes: Claude Auto, Codex Approve for me, Cursor Auto.
  // A user's last choice wins independently per family. The explicit Settings
  // "Start in plan mode" switch remains a higher-priority override wherever the
  // agent offers Plan.
  const remembered = resolvePermissionConfiguration(agentId);
  const plan = defaultPlanPermission(agentId, folder);
  const lastModeId = plan ? plan.lastModeId : (remembered.modeId ?? undefined);
  const permissionMode: ChatPermissionMode = plan ? plan.permissionMode : remembered.permissionMode;
  return { model, effort, permissionMode, lastModeId, fast, ...(speed ? { speed } : {}) };
}

// ── settings.toml mirror — the user [models] table ─────
//
// settings.toml is the durable source of truth. These synchronous browser
// caches feed startup and composer defaults. Setters enqueue only edited leaves
// in a durable outbox; the local engine acknowledges saves and file refreshes
// replace the confirmed cache. Pending edits survive failures and reconnects.
// Family === agent ID (claude/codex/cursor), so the mapping is identity.

const EFFORT_SET = new Set<ChatEffort>([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultracode",
  "persistent",
]);
function isEffort(v: unknown): v is ChatEffort {
  return typeof v === "string" && (EFFORT_SET as Set<string>).has(v);
}

/** While hydrating the cache FROM settings.toml, suppress the mirror so a
 *  hydration write never loops straight back into the file. */
let suppressMirror = false;
let lastProjectedModels: Record<string, unknown> | undefined;
export function legacyModelPreferences(): Record<string, unknown> {
  const legacy = hasModelDefaults() ? buildModelsTable() : {};
  lastProjectedModels ??= buildModelsTable();
  return legacy;
}

/** The user `[models]` table built from the cache. A null
 *  leaf deletes that key via applySettingsPatch, so the file mirrors the cache
 *  exactly (off toggles + unset efforts drop out, keeping the file clean). */
function buildModelsTable(): Record<string, unknown> {
  const defaultAgentId = getDefaultAgentId();
  let defaultModel: string | null = null;
  if (defaultAgentId) {
    defaultModel =
      effectiveFavoriteModel(defaultAgentId) ??
      modelsForAgent(defaultAgentId, null)[0]?.value ??
      null;
  }
  const migrationAgentId = defaultAgentId ?? legacyMigrationAgentId();
  if (migrationAgentId) {
    migrateLegacyConfigurationFor(
      migrationAgentId,
      effectiveFavoriteModel(migrationAgentId),
    );
  }
  const preferences = serializeModelPreferences();
  const permissionPreferences = serializePermissionPreferences();
  return {
    default: defaultModel,
    // Persist the OWNING agent too: `default` is a bare model value, and a value
    // can't reliably identify its agent (Cursor lists `claude-opus-4-8-thinking-high`
    // / `gpt-5.3-codex`, which embed or share other families' names). Storing the
    // agent makes the hydrate round-trip lossless. null deletes the key.
    default_agent: defaultAgentId,
    // Explicit migration cleanup: there is one global default now, represented
    // by default + default_agent above. The old multi-star table must not keep
    // rendering as three favorites after a downgrade/re-hydration round trip.
    favorites: null,
    // Keep an explicit empty array as the new-schema marker. That lets a
    // synced/settings-file clear replace stale device-local memory instead of
    // being mistaken for a legacy file that never had exact-model records.
    model_preferences: preferences,
    // Exact native ids are agent-scoped (not model-scoped). Keep an explicit
    // empty array so a synced settings clear replaces stale device-local memory.
    permission_preferences: permissionPreferences,
    default_plan_mode: getDefaultPlanMode() ? true : null,
    // Legacy global Fast was migrated onto the selected exact model.
    default_fast_mode: null,
    // Retired provider title selection: remove it on the next preference save.
    chat_title_model: null,
    claude_code: {
      // Legacy family effort was migrated onto the selected exact model.
      default_effort_level: null,
      // Remove retired app overrides from synced settings. Older files stay
      // readable, but neither value can configure a hidden limit or backup.
      fallback_model: null,
      budget_cap_usd: null,
      idle_timeout_minutes: getClaudeIdleTimeoutMinutes(),
      auto_memory_enabled: getClaudeAutoMemoryEnabled(),
      idle_compaction_enabled: getClaudeIdleCompactionEnabled(),
      output_style: getClaudeOutputStyle() === DEFAULT_CLAUDE_OUTPUT_STYLE ? null : getClaudeOutputStyle(),
      auto_compact_window: getClaudeAutoCompactWindow(),
    },
    codex: { default_thinking_level: null },
  };
}

/** Mirror the cache into the user settings.toml `[models]` table. Best-effort
 *  (like provider-prefs) — a missed write self-heals on the next change. No-op
 *  while hydrating, or when there's no engine bridge (web offline / boot). */
export function mirrorModelsToSettings(): void {
  if (suppressMirror) return;
  const models = buildModelsTable();
  queueAgentPreferenceChanges(
    { models },
    { models: lastProjectedModels ?? {} },
  );
  lastProjectedModels = models;
}

/** Copy a resolved `[models]` table into the synchronous cache. The exact-model
 * array is authoritative when present. Legacy family/global fields migrate only
 * to the selected default model; they never fan out to every model. */
export function hydrateModelsFromSettings(
  models: unknown,
  authoritative = false,
): void {
  if (!models || typeof models !== "object") return;
  const m = models as Record<string, unknown>;
  suppressMirror = true;
  try {
    // Recover the default AGENT: prefer the explicit `default_agent` (lossless,
    // and the only way to disambiguate a model value shared across agents), and
    // fall back to `default`'s catalog membership for a file that carries only
    // the model (a hand-edit, a config written by another tool, or one from before
    // the agent was persisted). NEVER substring-match the model value here — a
    // Cursor model like `claude-opus-4-8-thinking-high` would misclassify as
    // "claude" and silently switch the user's default agent.
    const explicitDefaultAgent =
      typeof m.default_agent === "string" && m.default_agent.trim()
        ? m.default_agent.trim()
        : null;
    const explicitFamily = explicitDefaultAgent
      ? agentFamily(explicitDefaultAgent)
      : "";
    // Infer ownership from the bare model only when the file did not provide
    // an agent. An extension is allowed to use a model id that also appears in
    // the curated catalog; its explicit identity must still win.
    const inferredFamily =
      !explicitDefaultAgent && typeof m.default === "string" && m.default
        ? familyForModelValue(m.default)
        : "";
    // A current file's bare default is the one global model. A legacy favorites
    // table wins for its selected default family because older mirrors wrote the
    // fallback to `default` and the user's real choice to `favorites.<family>`.
    const curatedFavorites = curatedLegacyFavorites(m.favorites);
    // A file carrying ONLY a favorites table still has to migrate here, by the
    // same sole-family rule the localStorage read uses: the old mirror wrote
    // `default`/`default_agent` only when a default agent existed, so a
    // star-but-no-agent user's file has favorites alone — and buildModelsTable
    // deletes that key on the very next mirror write.
    const fam =
      explicitFamily ||
      inferredFamily ||
      (explicitDefaultAgent ? "" : soleLegacyFavoriteFamily(m.favorites));
    if (fam) {
      const legacyFavorite = curatedFavorites.get(fam);
      const candidate =
        legacyFavorite ??
        (typeof m.default === "string" && m.default ? m.default : null);
      const fallback = defaultFavoriteModelFor(fam);
      const rawModel =
        candidate === fallback && !legacyFavorite ? null : candidate;
      const current = getFavoriteSelection();
      if (current?.agentId !== fam || current.model !== rawModel) {
        setFavoriteModel(fam, rawModel);
      }
    } else if (explicitDefaultAgent) {
      // Preserve extension-provided agent ids even though the curated global
      // model record is family-scoped to Claude/Codex/Cursor.
      if (getDefaultAgentId() !== explicitDefaultAgent) {
        setDefaultAgentId(explicitDefaultAgent);
      }
    } else if (
      (authoritative || Array.isArray(m.model_preferences)) &&
      typeof m.default !== "string" &&
      getDefaultAgentId() !== null
    ) {
      // A confirmed read or an explicit exact-model array makes an absent
      // default authoritative. Additive legacy reads keep the cached choice.
      setDefaultAgentId(null);
    }
    const plan = m.default_plan_mode === true;
    if (getDefaultPlanMode() !== plan) setDefaultPlanMode(plan);
    const claude = (m.claude_code as Record<string, unknown> | undefined)
      ?.default_effort_level;
    const codex = (m.codex as Record<string, unknown> | undefined)
      ?.default_thinking_level;

    if (Array.isArray(m.model_preferences)) {
      replaceModelPreferences(m.model_preferences);
      setSetting(DEFAULT_EFFORT_KEY, {});
      setSetting(DEFAULT_FAST_KEY, false);
    } else if ((authoritative || !hasModelPreferenceStorage()) && (fam || isEffort(claude) || isEffort(codex) || m.default_fast_mode === true)) {
      // A confirmed legacy file also replaces an already-populated cache.
      // Defaulting its missing array to [] would skip these migration inputs.
      // Loss-minimizing migration: an old field described only its family's
      // prior selected model. Other models keep their catalog born defaults.
      // EVERY family migrates here for the same reason the
      // localStorage pass does — the marker below closes the door behind it,
      // and buildModelsTable then deletes both legacy keys from the file.
      replaceModelPreferences([]);
      const legacyFast = m.default_fast_mode === true;
      for (const [owner, legacyEffort] of [
        ["claude", claude],
        ["codex", codex],
      ] as const) {
        const selectedModel = legacySelectedModel(owner);
        if (selectedModel && isEffort(legacyEffort)) {
          setModelPreference(owner, selectedModel, { effort: legacyEffort });
        }
      }
      // Global Fast can only describe the default family's own model.
      const fastOwner = fam || (isEffort(claude) || legacyFast ? "claude" : "codex");
      const selectedModel = legacySelectedModel(fastOwner);
      if (selectedModel && legacyFast) {
        setModelPreference(fastOwner, selectedModel, { fast: true });
      }
      if (hasModelPreferenceStorage()) {
        setSetting(DEFAULT_EFFORT_KEY, {});
        setSetting(DEFAULT_FAST_KEY, false);
      }
    } else if (authoritative) {
      replaceModelPreferences([]);
      setSetting(DEFAULT_EFFORT_KEY, {});
      setSetting(DEFAULT_FAST_KEY, false);
    }
    if (authoritative || Array.isArray(m.permission_preferences)) {
      replacePermissionPreferences(m.permission_preferences);
    }
    // Only active settings hydrate. Legacy fallback/cap values are ignored.
    const cc = m.claude_code as Record<string, unknown> | undefined;
    const idleTimeout = isClaudeIdleTimeoutMinutes(cc?.idle_timeout_minutes)
      ? cc.idle_timeout_minutes
      : DEFAULT_CLAUDE_IDLE_TIMEOUT_MINUTES;
    if (getClaudeIdleTimeoutMinutes() !== idleTimeout) {
      setClaudeIdleTimeoutMinutes(idleTimeout);
    }
    const autoMemory =
      typeof cc?.auto_memory_enabled === "boolean"
        ? cc.auto_memory_enabled
        : DEFAULT_CLAUDE_AUTO_MEMORY_ENABLED;
    if (getClaudeAutoMemoryEnabled() !== autoMemory) {
      setClaudeAutoMemoryEnabled(autoMemory);
    }
    const idleCompaction =
      typeof cc?.idle_compaction_enabled === "boolean"
        ? cc.idle_compaction_enabled
        : DEFAULT_CLAUDE_IDLE_COMPACTION_ENABLED;
    if (getClaudeIdleCompactionEnabled() !== idleCompaction) {
      setClaudeIdleCompactionEnabled(idleCompaction);
    }
    const outputStyle = isClaudeOutputStyle(cc?.output_style) ? cc.output_style : DEFAULT_CLAUDE_OUTPUT_STYLE;
    if (getClaudeOutputStyle() !== outputStyle) setClaudeOutputStyle(outputStyle);
    const autoCompactWindow = isClaudeAutoCompactWindow(cc?.auto_compact_window) ? cc.auto_compact_window : null;
    if (getClaudeAutoCompactWindow() !== autoCompactWindow) setClaudeAutoCompactWindow(autoCompactWindow);
  } finally {
    suppressMirror = false;
    lastProjectedModels = buildModelsTable();
  }
}

/** True when the cache holds at least one explicit default worth migrating into
 *  an empty settings.toml on first boot (so an existing user's choices land in
 *  the file without them having to re-pick). */
export function hasModelDefaults(): boolean {
  if (getFavoriteSelection() || getDefaultAgentId()) return true;
  if (getDefaultPlanMode()) return true;
  if (serializeModelPreferences().length > 0) return true;
  if (serializePermissionPreferences().length > 0) return true;
  if (getClaudeIdleTimeoutMinutes() !== DEFAULT_CLAUDE_IDLE_TIMEOUT_MINUTES)
    return true;
  if (getClaudeAutoMemoryEnabled() !== DEFAULT_CLAUDE_AUTO_MEMORY_ENABLED)
    return true;
  if (getClaudeIdleCompactionEnabled() !== DEFAULT_CLAUDE_IDLE_COMPACTION_ENABLED)
    return true;
  if (getClaudeOutputStyle() !== DEFAULT_CLAUDE_OUTPUT_STYLE) return true;
  if (getClaudeAutoCompactWindow() !== null) return true;
  // Legacy values count only until the exact-model migration marker lands.
  if (!hasModelPreferenceStorage()) {
    const effort = readEffortMap();
    return Boolean(effort.claude || effort.codex || getDefaultFastMode());
  }
  return false;
}

// ── Pub/sub bus (mirrors model-favorites.ts) ─────────────

type Listener = () => void;
const listeners = new Set<Listener>();

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* listeners shouldn't throw; keep going */
    }
  }
}

/** Hook: `[on, setOn]` for the "start new chats in plan mode" default. */
export function useDefaultPlanMode(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState<boolean>(getDefaultPlanMode);
  useEffect(() => {
    const sync = () => setOn(getDefaultPlanMode());
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, []);
  const set = useCallback((next: boolean) => setDefaultPlanMode(next), []);
  return [on, set];
}
