import { z } from "zod";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The highest version of each versioned preference this build reads. A value
 * written by a newer build is treated as absent here and is never overwritten. */
export const PERSONAL_PREFERENCE_VERSIONS = {
  code_font: 1,
  color_theme: 1,
  model_favorites: 2,
} as const;

/** Model Favorites hold at most this many models. */
export const MODEL_FAVORITES_LIMIT = 7;
const FAVORITE_AGENT_ID_MAX = 256;
const FAVORITE_MODEL_MAX = 512;
const FAVORITES_SEEDED_LIMIT = 64;

const themeColorInputSchema = z.object({
  base: z.object({
    hue: z.number().min(0).max(360),
    intensity: z.number().min(0).max(100),
  }),
  accent: z.union([
    z.literal("auto"),
    z.string().regex(/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i),
  ]),
  contrast: z.number().min(0).max(1),
});

/** A value saved before its preference carried a version is that preference's first version. */
const unversioned = (version: number) => (value: unknown) =>
  isRecord(value) && value.v === undefined ? { ...value, v: version } : value;

/** Favorites written by earlier builds are kept as those builds read them:
 * blank, over-long, duplicate and surplus entries are dropped, never the whole list.
 * Version 1 had no starter list; it reads as one with nothing offered yet. */
function tidyModelFavorites(value: unknown): unknown {
  if (!isRecord(value) || !Array.isArray(value.entries)) return value;
  const list: unknown[] = value.entries;
  const raw =
    value.v === undefined || value.v === 1
      ? { ...value, v: PERSONAL_PREFERENCE_VERSIONS.model_favorites }
      : value;
  const entries: Array<{ agentId: string; model: string }> = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const { agentId, model } = item;
    if (typeof agentId !== "string" || typeof model !== "string") continue;
    const entry = { agentId: agentId.trim(), model: model.trim() };
    if (!entry.agentId || !entry.model) continue;
    if (entry.agentId.length > FAVORITE_AGENT_ID_MAX || entry.model.length > FAVORITE_MODEL_MAX) continue;
    if (entries.some((e) => e.agentId === entry.agentId && e.model === entry.model)) continue;
    entries.push(entry);
    if (entries.length === MODEL_FAVORITES_LIMIT) break;
  }
  const seeded = Array.isArray(raw.seeded)
    ? [
        ...new Set(
          raw.seeded.filter(
            (s): s is string => typeof s === "string" && s.length > 0 && s.length <= FAVORITE_AGENT_ID_MAX,
          ),
        ),
      ].slice(0, FAVORITES_SEEDED_LIMIT)
    : [];
  return { ...raw, entries, seeded };
}

// Keep the dependency-free prepaint in index.html in sync. Quoted CSS strings
// and JSON strings share escaping once controls and lone surrogates are excluded.
export const codeFontFamilySchema = z.string().min(1).max(128).refine(
  name => name === name.trim() && !name.startsWith(".") && !/^Geist Mono( Variable)?$/i.test(name) &&
    !/[\p{Cc}\p{Cs}\u2028\u2029;{}]/u.test(name),
);
export const codeFontPreferenceSchema = z.object({
  v: z.literal(PERSONAL_PREFERENCE_VERSIONS.code_font),
  family: codeFontFamilySchema,
});

export const colorThemePreferenceSchema = z.preprocess(
  unversioned(PERSONAL_PREFERENCE_VERSIONS.color_theme),
  z.object({
    v: z.literal(PERSONAL_PREFERENCE_VERSIONS.color_theme),
    theme: themeColorInputSchema,
    /** The last look that was not a built-in one, for Appearance's Custom tile. */
    custom: themeColorInputSchema.optional(),
  }),
);

export const modelFavoritesPreferenceSchema = z.preprocess(
  tidyModelFavorites,
  z.object({
    v: z.literal(PERSONAL_PREFERENCE_VERSIONS.model_favorites),
    entries: z
      .array(
        z.object({
          agentId: z.string().max(FAVORITE_AGENT_ID_MAX),
          model: z.string().max(FAVORITE_MODEL_MAX),
        }),
      )
      .max(MODEL_FAVORITES_LIMIT),
    /** Agent families whose starter model was already offered. */
    seeded: z.array(z.string().max(FAVORITE_AGENT_ID_MAX)).max(FAVORITES_SEEDED_LIMIT),
  }),
);

/** App preferences only. Navigation, chats, credentials, caches, and native
 * provider settings have separate owners and never enter this table. */
export const personalPreferencesSchema = z
  .object({
    appearance: z.object({
      // Persisted or synced orka-black reads as dark; the public schema lists only current modes.
      mode: z.preprocess(
        (mode) => (mode === "orka-black" ? "dark" : mode),
        z.enum(["system", "light", "dark"]),
      ),
      codeThemes: z
        .object({ dark: z.string().optional(), light: z.string().optional() })
        .default({}),
      // Older documents omit chat width and read as Normal.
      chatWidth: z.enum(["narrow", "normal", "wide"]).optional(),
    }),
    experimental: z.record(z.string(), z.boolean()),
    show_hidden_workspaces: z.boolean(),
    follow_up_behavior: z.enum(["queue", "steer"]),
    // Older documents omit it and read as Enter. "mod-enter" is ⌘Enter, or Ctrl+Enter off a Mac.
    send_key: z.enum(["enter", "mod-enter"]),
    restart_automatically_on_update: z.boolean(),
    // Older documents omit it and read as on.
    show_in_between_messages: z.boolean(),
    // Older documents omit it and read as off.
    show_all_steps: z.boolean(),
    // Older documents omit it and read as off: resuming spends the plan with nobody there.
    resume_at_limit_reset: z.boolean(),
    // Scrollback size per terminal in bytes; unknown sizes read as the default.
    terminal_scrollback_bytes: z.number().int().positive(),
    // Older documents omit it and read as off: only required checks hold Merge.
    wait_for_all_checks: z.boolean(),
    // Older documents omit it and read as off: Zeros leaves a merged PR's branch on GitHub.
    delete_branch_after_merge: z.boolean(),
    // Older documents omit it and read as off: Merge waits for checks without arming GitHub auto-merge.
    auto_merge_when_ready: z.boolean(),
    internal: z.record(z.string(), z.boolean()),
    enabled_agents: z.object({ ids: z.array(z.string()).max(128) }),
    terminal_agents: z
      .array(
        z
          .object({
            id: z.string(),
            name: z.string(),
            binary: z.string(),
            launchCommand: z.string(),
          })
          .passthrough(),
      )
      .max(128),
    default_terminal_agent: z.string(),
    removed_terminal_agents: z.array(z.string()).max(256),
    analytics_opt_out: z.boolean(),
    analytics_notice_seen: z.boolean(),
    // This Mac's colour theme from Settings → Appearance; the token values
    // generated from it are a paint cache in browser storage, never stored here.
    code_font: codeFontPreferenceSchema,
    color_theme: colorThemePreferenceSchema,
    // Model Favorites in the picker's order. The Default stamp is not stored
    // here: it is the default model in the agent preferences (`models.default`).
    model_favorites: modelFavoritesPreferenceSchema,
  })
  .partial();
export type PersonalPreferences = z.infer<typeof personalPreferencesSchema>;
export type PersonalPreferenceKey = keyof PersonalPreferences;
/** Existing storage names are synchronous caches and migration inputs. */
export const PERSONAL_PREFERENCE_STORAGE: Readonly<
  Record<PersonalPreferenceKey, string>
> = {
  appearance: "zeros.appearance.v2",
  experimental: "zeros.experimentalFeatures",
  show_hidden_workspaces: "zeros:dashboard-show-hidden:v1",
  follow_up_behavior: "zeros.followUpBehavior",
  send_key: "zeros.sendKey",
  restart_automatically_on_update: "zeros.restartAutomaticallyOnUpdate",
  show_in_between_messages: "zeros.showInBetweenMessages",
  show_all_steps: "zeros.showAllSteps",
  resume_at_limit_reset: "zeros.resumeAtLimitReset",
  terminal_scrollback_bytes: "zeros.terminalScrollbackBytes",
  wait_for_all_checks: "zeros.waitForAllChecks",
  delete_branch_after_merge: "zeros.deleteBranchAfterMerge",
  auto_merge_when_ready: "zeros.autoMergeWhenReady",
  internal: "zeros.internalFeatures",
  enabled_agents: "zeros.agent.enabledAgents",
  terminal_agents: "zeros-terminal-agents:catalog",
  default_terminal_agent: "zeros-terminal-agents:default",
  removed_terminal_agents: "zeros-terminal-agents:removed",
  analytics_opt_out: "zeros-analytics:opt-out",
  analytics_notice_seen: "zeros-analytics:notice-seen",
  code_font: "zeros.appearance.codeFont",
  color_theme: "zeros.appearance.colorTheme",
  model_favorites: "zeros-model-dock",
};

/** Where a preference lived before it had a cache of its own: read once, by the import, when its cache is empty. */
export const PERSONAL_PREFERENCE_LEGACY_STORAGE: Readonly<
  Partial<Record<PersonalPreferenceKey, string>>
> = {
  // Also the paint-only mirror the window's prepaint reads (index.html).
  color_theme: "zeros.appearance.theme.v1",
};

/** Whether `value` was written by a newer build than this one. */
export function isNewerPersonalPreference(key: string, value: unknown): boolean {
  if (!Object.hasOwn(PERSONAL_PREFERENCE_VERSIONS, key) || !isRecord(value)) return false;
  const supported = PERSONAL_PREFERENCE_VERSIONS[key as keyof typeof PERSONAL_PREFERENCE_VERSIONS];
  return typeof value.v === "number" && value.v > supported;
}

/** Each preference on its own: one unreadable value (a hand edit, or one from a
 * newer build) is left out without hiding the others. */
export function readPersonalPreferences(value: unknown): {
  preferences: PersonalPreferences;
  ignored: PersonalPreferenceKey[];
} {
  const preferences: Record<string, unknown> = {};
  const ignored: PersonalPreferenceKey[] = [];
  if (!isRecord(value)) return { preferences, ignored };
  for (const key of Object.keys(personalPreferencesSchema.shape) as PersonalPreferenceKey[]) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
    const parsed = personalPreferencesSchema.shape[key].safeParse(value[key]);
    if (parsed.success && parsed.data !== undefined) preferences[key] = parsed.data;
    else ignored.push(key);
  }
  return { preferences: preferences as PersonalPreferences, ignored };
}

/** Orders the store's answers: `seq` advances on every committed settings
 * change within one engine run (`boot`). A window drops an answer older than
 * the newest one any window has applied, so a slow read cannot undo a newer
 * write in the shared caches. Answers from different runs are not ordered. */
export const personalPreferencesRevisionSchema = z.object({
  boot: z.string().min(1).max(128),
  seq: z.number().int().nonnegative(),
});
export type PersonalPreferencesRevision = z.infer<typeof personalPreferencesRevisionSchema>;

/** Whether `answer` predates `applied`. */
export function isOlderPersonalPreferencesRevision(
  answer: PersonalPreferencesRevision,
  applied: PersonalPreferencesRevision | null,
): boolean {
  return applied !== null && answer.boot === applied.boot && answer.seq < applied.seq;
}
