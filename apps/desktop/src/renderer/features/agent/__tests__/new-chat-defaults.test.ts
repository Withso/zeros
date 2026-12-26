// Regression: the unified "default model" must round-trip through settings.toml
// without flipping the user's default AGENT. The mirror writes a bare model
// value to [models].default, and hydrate reads it back — on the same device the
// mirror's own write triggers a re-resolve that runs hydrate seconds later. A
// Cursor model whose value embeds another family's name (e.g.
// `claude-opus-4-8-thinking-high`) must NOT be substring-matched back to claude.

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  getDefaultAgentId,
  pickDefaultAgentId,
  pickAgentForNewChat,
  setDefaultAgentId,
} from "../../settings/default-agent";
import {
  effectiveFavoriteModel,
  getFavoriteSelection,
  getFavoriteModel,
  migrateDefaultModelSelection,
  setFavoriteModel,
} from "../model-favorites";
import { defaultFavoriteModelFor, resolveModelOption } from "../model-catalog";
import {
  hasModelDefaults,
  hydrateModelsFromSettings,
  legacyModelPreferences,
  mirrorModelsToSettings,
  newChatBornDefaults,
  rememberModelConfiguration,
  rememberPermissionMode,
  setDefaultPlanMode,
} from "../new-chat-defaults";
import {
  DEFAULT_CLAUDE_IDLE_TIMEOUT_MINUTES,
  getClaudeAutoMemoryEnabled,
  getClaudeIdleTimeoutMinutes,
  getClaudeIdleCompactionEnabled,
  getClaudeOutputStyle,
  getClaudeAutoCompactWindow,
  isClaudeWakeupBeyondIdleTimeout,
  setClaudeAutoMemoryEnabled,
  setClaudeIdleTimeoutMinutes,
  setClaudeIdleCompactionEnabled,
  setClaudeOutputStyle,
  setClaudeAutoCompactWindow,
} from "../reliability-settings";
import {
  resolveModelConfiguration,
  getModelPreference,
  setModelPreference,
  MODEL_PREFERENCES_KEY,
} from "../model-preferences";
import type { BridgeRegistryAgent } from "../../../platform/bridge/messages";
import { getSetting, setSetting } from "../../../platform/settings";
import { acceptAgentPreferences, pendingAgentPreferences } from "../../../platform/agent-preferences";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { setPermissionPreference } from "../permission-preferences";

const CLOUD_FOLDER = cloudWorkspaceKey({
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
});

// The test env is `environment: "node"`; native/settings is localStorage-backed.
// Install a minimal in-memory Storage so the default-agent / favorite caches work.
function installLocalStorage(): void {
  const store = new Map<string, string>();
  const fake = {
    getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
    key: () => null,
    length: 0,
  };
  (globalThis as { localStorage?: Storage }).localStorage =
    fake as unknown as Storage;
}

describe("hydrateModelsFromSettings — default agent round-trip", () => {
  beforeEach(() => installLocalStorage());
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it("keeps Cursor as the default when default_agent records it (no flip to claude)", () => {
    setDefaultAgentId("cursor");
    setFavoriteModel("cursor", "claude-opus-4-8-thinking-high");
    // The file the mirror writes, read back by hydrate.
    hydrateModelsFromSettings({
      default: "claude-opus-4-8-thinking-high",
      default_agent: "cursor",
    });
    expect(getDefaultAgentId()).toBe("cursor");
    expect(getFavoriteModel("cursor")).toBe("claude-opus-4-8-thinking-high");
  });

  it("clears a deleted file default and per-model choices on authoritative refresh", () => {
    setDefaultAgentId("codex");
    setFavoriteModel("codex", "gpt-5.5");
    rememberModelConfiguration("codex", "gpt-5.5", { effort: "high" });
    hydrateModelsFromSettings({}, true);
    expect(getDefaultAgentId()).toBeNull();
    expect(getFavoriteSelection()).toBeNull();
    expect(getSetting(MODEL_PREFERENCES_KEY, [])).toEqual([]);
  });

  it("does NOT misclassify a claude-branded Cursor model when only `default` is present", () => {
    // The reported bug: agentFamily() substring-matched the value → "claude" →
    // the default agent silently flipped. The 2026-07 curated catalog no longer
    // lists this Cursor model, so membership can't recover its family either —
    // the value must simply be IGNORED (no flip to claude, nothing written).
    hydrateModelsFromSettings({ default: "claude-opus-4-8-thinking-high" });
    expect(getDefaultAgentId()).toBeNull();
    expect(getFavoriteModel("claude")).toBeNull();
  });

  it("recovers a no-substring-match Cursor model from a legacy file via catalog membership", () => {
    hydrateModelsFromSettings({ default: "composer-2.5" });
    expect(getDefaultAgentId()).toBe("cursor");
    // An old saved default remains concrete after the catalog fallback moves.
    expect(getFavoriteModel("cursor")).toBe("composer-2.5");
    expect(effectiveFavoriteModel("cursor")).toBe("composer-2.5");
  });

  it("round-trips a normal claude default unchanged", () => {
    hydrateModelsFromSettings({
      default: "claude-opus-4-8[1m]",
      default_agent: "claude",
    });
    expect(getDefaultAgentId()).toBe("claude");
    // A still-supported non-fallback model remains the exact global default.
    expect(effectiveFavoriteModel("claude")).toBe("claude-opus-4-8[1m]");
  });
});

describe("retired title preferences", () => {
  beforeEach(() => installLocalStorage());
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it("ignores saved title providers without changing new-chat defaults", () => {
    setSetting("chat-title-model", "composer-2.5");
    expect(hasModelDefaults()).toBe(false);
    const before = newChatBornDefaults("claude");
    hydrateModelsFromSettings({ chat_title_model: "gpt-5.6-luna" });
    expect(hasModelDefaults()).toBe(false);
    expect(newChatBornDefaults("claude")).toEqual(before);
  });
});

describe("Claude idle timeout (Settings → Models → Claude)", () => {
  beforeEach(() => installLocalStorage());
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it("defaults to 30 minutes and accepts only the four bounded choices", () => {
    expect(getClaudeIdleTimeoutMinutes()).toBe(
      DEFAULT_CLAUDE_IDLE_TIMEOUT_MINUTES,
    );
    for (const value of [60, 120, 300] as const) {
      setClaudeIdleTimeoutMinutes(value);
      expect(getClaudeIdleTimeoutMinutes()).toBe(value);
    }
    setClaudeIdleTimeoutMinutes(999 as never);
    expect(getClaudeIdleTimeoutMinutes()).toBe(
      DEFAULT_CLAUDE_IDLE_TIMEOUT_MINUTES,
    );
  });

  it("hydrates a persisted choice and treats an absent or invalid value as the default", () => {
    hydrateModelsFromSettings({
      claude_code: { idle_timeout_minutes: 300 },
    });
    expect(getClaudeIdleTimeoutMinutes()).toBe(300);

    hydrateModelsFromSettings({});
    expect(getClaudeIdleTimeoutMinutes()).toBe(30);

    setClaudeIdleTimeoutMinutes(120);
    hydrateModelsFromSettings({
      claude_code: { idle_timeout_minutes: 999 },
    });
    expect(getClaudeIdleTimeoutMinutes()).toBe(30);
  });

  it("warns only when a future wake-up is strictly beyond the chosen timeout", () => {
    const now = 10_000;
    expect(isClaudeWakeupBeyondIdleTimeout(now + 30 * 60_000, 30, now)).toBe(
      false,
    );
    expect(
      isClaudeWakeupBeyondIdleTimeout(now + 30 * 60_000 + 1, 30, now),
    ).toBe(true);
    expect(isClaudeWakeupBeyondIdleTimeout(now - 1, 30, now)).toBe(false);
    expect(isClaudeWakeupBeyondIdleTimeout(Number.NaN, 30, now)).toBe(false);
  });
});

describe("Claude auto memory (Settings → Models → Claude)", () => {
  beforeEach(() => installLocalStorage());
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it("defaults on and round-trips an explicit disabled choice", () => {
    expect(getClaudeAutoMemoryEnabled()).toBe(true);
    setClaudeAutoMemoryEnabled(false);
    expect(getClaudeAutoMemoryEnabled()).toBe(false);

    hydrateModelsFromSettings({
      claude_code: { auto_memory_enabled: true },
    });
    expect(getClaudeAutoMemoryEnabled()).toBe(true);

    hydrateModelsFromSettings({
      claude_code: { auto_memory_enabled: false },
    });
    expect(getClaudeAutoMemoryEnabled()).toBe(false);
  });

  it("treats an absent or malformed file value as the native enabled default", () => {
    setClaudeAutoMemoryEnabled(false);
    hydrateModelsFromSettings({});
    expect(getClaudeAutoMemoryEnabled()).toBe(true);

    setClaudeAutoMemoryEnabled(false);
    hydrateModelsFromSettings({
      claude_code: { auto_memory_enabled: "yes" },
    });
    expect(getClaudeAutoMemoryEnabled()).toBe(true);
  });
});

describe("Claude idle compaction preferences", () => {
  beforeEach(() => {
    installLocalStorage();
    acceptAgentPreferences({}, pendingAgentPreferences());
  });
  afterEach(() => {
    acceptAgentPreferences({}, pendingAgentPreferences());
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it("defaults off for new, legacy, and malformed settings without changing auto memory", () => {
    expect(getClaudeIdleCompactionEnabled()).toBe(false);
    expect(hasModelDefaults()).toBe(false);
    setSetting("claude-idle-compaction-enabled", "yes");
    expect(getClaudeIdleCompactionEnabled()).toBe(false);
    for (const claude_code of [undefined, { auto_memory_enabled: false }, { idle_compaction_enabled: "yes" }]) {
      setClaudeIdleCompactionEnabled(true);
      hydrateModelsFromSettings({ claude_code });
      expect(getClaudeIdleCompactionEnabled()).toBe(false);
      expect(getClaudeAutoMemoryEnabled()).toBe(claude_code?.auto_memory_enabled !== false);
    }
  });

  it("round-trips both choices and queues only the edited synced preference leaf", () => {
    hydrateModelsFromSettings({}, true);
    setClaudeIdleCompactionEnabled(true);
    expect(hasModelDefaults()).toBe(true);
    expect(legacyModelPreferences()).toMatchObject({ claude_code: { idle_compaction_enabled: true } });
    mirrorModelsToSettings();
    const key = JSON.stringify(["models", "claude_code", "idle_compaction_enabled"]);
    expect([...pendingAgentPreferences().values()]).toMatchObject([
      { path: ["models", "claude_code", "idle_compaction_enabled"], value: true },
    ]);
    acceptAgentPreferences({}, pendingAgentPreferences());
    hydrateModelsFromSettings({ claude_code: { idle_compaction_enabled: true } }, true);
    expect(getClaudeIdleCompactionEnabled()).toBe(true);
    setClaudeIdleCompactionEnabled(false);
    mirrorModelsToSettings();
    expect(pendingAgentPreferences().get(key)?.value).toBe(false);
    hydrateModelsFromSettings({ claude_code: { idle_compaction_enabled: false } }, true);
    expect(getClaudeIdleCompactionEnabled()).toBe(false);
  });
});

describe("Claude output style", () => {
  beforeEach(() => installLocalStorage());
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it("defaults to Default, ignores unknown names, and round-trips through settings.toml", () => {
    hydrateModelsFromSettings({}, true);
    expect(getClaudeOutputStyle()).toBe("Default");
    setSetting("claude-output-style", "Pirate");
    expect(getClaudeOutputStyle()).toBe("Default");
    setClaudeOutputStyle("Learning");
    expect(hasModelDefaults()).toBe(true);
    mirrorModelsToSettings();
    expect(pendingAgentPreferences().get(JSON.stringify(["models", "claude_code", "output_style"]))?.value).toBe("Learning");
    acceptAgentPreferences({}, pendingAgentPreferences());
    hydrateModelsFromSettings({ claude_code: { output_style: "learning" } }, true);
    expect(getClaudeOutputStyle()).toBe("Default");
    hydrateModelsFromSettings({ claude_code: { output_style: "Concise" } }, true);
    expect(getClaudeOutputStyle()).toBe("Concise");
  });
});

describe("Claude auto-compact window", () => {
  beforeEach(() => installLocalStorage());
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it("defaults to Claude's own rule and round-trips an offered window through settings.toml", () => {
    hydrateModelsFromSettings({}, true);
    expect(getClaudeAutoCompactWindow()).toBeNull();
    expect(hasModelDefaults()).toBe(false);
    setClaudeAutoCompactWindow(200_000);
    expect(hasModelDefaults()).toBe(true);
    mirrorModelsToSettings();
    expect(pendingAgentPreferences().get(JSON.stringify(["models", "claude_code", "auto_compact_window"]))?.value).toBe(200_000);
    acceptAgentPreferences({}, pendingAgentPreferences());
    hydrateModelsFromSettings({ claude_code: { auto_compact_window: 50_000 } }, true);
    expect(getClaudeAutoCompactWindow()).toBeNull();
    hydrateModelsFromSettings({ claude_code: { auto_compact_window: 300_000 } }, true);
    expect(getClaudeAutoCompactWindow()).toBe(300_000);
  });
});

// ── One global default model + per-family product fallbacks ──

describe("favorite models — catalog fallbacks + user stars", () => {
  beforeEach(() => installLocalStorage());
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it("falls back to the curated defaultFavorites when nothing is starred", () => {
    expect(defaultFavoriteModelFor("claude")).toBe("claude-opus-5-5[1m]");
    expect(defaultFavoriteModelFor("codex")).toBe("gpt-6.1-sol");
    expect(defaultFavoriteModelFor("cursor")).toBe("grok-4.7");
    expect(effectiveFavoriteModel("claude")).toBe("claude-opus-5-5[1m]");
    expect(effectiveFavoriteModel("codex")).toBe("gpt-6.1-sol");
    expect(effectiveFavoriteModel("cursor")).toBe("grok-4.7");
  });

  it("keeps exactly one favorite globally and clearing it reverts to the family fallback", () => {
    setFavoriteModel("claude", "claude-fable-5[1m]");
    expect(effectiveFavoriteModel("claude")).toBe("claude-fable-5[1m]");
    setFavoriteModel("codex", "gpt-6.2-astra");
    expect(getFavoriteModel("claude")).toBeNull();
    expect(getFavoriteModel("codex")).toBe("gpt-6.2-astra");
    expect(getFavoriteSelection()).toEqual({
      agentId: "codex",
      model: "gpt-6.2-astra",
    });
    setFavoriteModel("claude", null);
    expect(getFavoriteModel("claude")).toBeNull();
    expect(effectiveFavoriteModel("claude")).toBe("claude-opus-5-5[1m]");
  });

  it("reads the legacy pair without writing, then normalizes it once at boot", () => {
    // Every model surface calls this during render, so the read must be pure —
    // a render-phase localStorage write is a side effect React may double-run
    // or discard. The boot step is the only writer.
    setSetting("default-agent-id", "claude");
    setSetting("favorite-models-by-family", { claude: "claude-fable-5[1m]" });
    expect(getFavoriteSelection()).toEqual({
      agentId: "claude",
      model: "claude-fable-5[1m]",
    });
    expect(getSetting("default-model-selection", null)).toBeNull();

    expect(migrateDefaultModelSelection()).toBe(true);
    expect(getSetting("default-model-selection", null)).toEqual({
      agentId: "claude",
      model: "claude-fable-5[1m]",
    });
    // Idempotent, and it never overwrites a real selection.
    expect(migrateDefaultModelSelection()).toBe(false);
    setFavoriteModel("codex", "gpt-6.2-astra");
    expect(migrateDefaultModelSelection()).toBe(false);
    expect(getFavoriteSelection()).toEqual({
      agentId: "codex",
      model: "gpt-6.2-astra",
    });
  });

  // The old composer's star deliberately never set `default-agent-id`, so a
  // user who only ever starred a model has favorites and no agent id. Requiring
  // the agent id to read the star dropped that choice on upgrade — and the
  // mirror then deleted the durable copy from settings.toml.
  it("carries a legacy star that was saved without any default agent", () => {
    setSetting("favorite-models-by-family", { claude: "claude-sonnet-5[1m]" });

    expect(getFavoriteSelection()).toEqual({
      agentId: "claude",
      model: "claude-sonnet-5[1m]",
    });
    expect(effectiveFavoriteModel("claude")).toBe("claude-sonnet-5[1m]");
    expect(getDefaultAgentId()).toBe("claude");
    expect(newChatBornDefaults("claude").model).toBe("claude-sonnet-5[1m]");
    expect(migrateDefaultModelSelection()).toBe(true);
  });

  // Two stars and no recorded default is a real ambiguity: the old model let
  // all three coexist and nothing in storage says which one was the user's
  // default. Forging an agent identity out of that would silently move their
  // provider, so those keep resolving through the catalog fallbacks.
  it("does not forge an agent from an ambiguous multi-family legacy map", () => {
    setSetting("favorite-models-by-family", {
      claude: "claude-sonnet-5[1m]",
      codex: "gpt-5.5",
    });

    expect(getFavoriteSelection()).toBeNull();
    expect(getDefaultAgentId()).toBeNull();
    expect(effectiveFavoriteModel("claude")).toBe("claude-opus-5-5[1m]");
  });

  it("migrates a settings.toml favorites table that carries no default", () => {
    hydrateModelsFromSettings({ favorites: { cursor: "grok-4.5-xhigh" } });

    expect(getDefaultAgentId()).toBe("cursor");
    expect(getFavoriteModel("cursor")).toBe("grok-4.5-xhigh");
  });

  it("ignores a stale star for a since-retired model id (catalog update)", () => {
    // A pre-v4-catalog user starred Opus 4.7; the id is gone. New chats must
    // NOT be born with a dead model — resolution falls to the fallback while
    // the raw star stays in storage (a future catalog could revive it).
    setFavoriteModel("claude", "claude-opus-4-7");
    expect(getFavoriteModel("claude")).toBe("claude-opus-4-7");
    expect(effectiveFavoriteModel("claude")).toBe("claude-opus-5-5[1m]");
    expect(newChatBornDefaults("claude").model).toBe("claude-opus-5-5[1m]");
  });

  it("preserves a saved account-dependent Cursor model and legacy alias as the default identity", () => {
    for (const saved of ["grok-4.5", "grok-4.5-xhigh"]) {
      setFavoriteModel("cursor", saved);
      expect(getFavoriteModel("cursor")).toBe(saved);
      expect(effectiveFavoriteModel("cursor")).toBe(saved);
      expect(newChatBornDefaults("cursor").model).toBe(saved);
      expect(resolveModelOption("cursor", null, null)).toMatchObject({
        value: saved,
        label: "Cursor Grok 4.5",
        selectable: false,
      });
    }
  });

  it("newChatBornDefaults opens on the effective favorite with its catalog effort", () => {
    expect(newChatBornDefaults("claude").model).toBe("claude-opus-5-5[1m]");
    expect(newChatBornDefaults("claude").effort).toBe("medium");
    expect(newChatBornDefaults("codex").model).toBe("gpt-6.1-sol");
    expect(newChatBornDefaults("codex").effort).toBe("max");
    expect(newChatBornDefaults("cursor").model).toBe("grok-4.7");
    expect(newChatBornDefaults("cursor").effort).toBe("xhigh");
    setFavoriteModel("codex", "gpt-6.2-sol");
    expect(newChatBornDefaults("codex").model).toBe("gpt-6.2-sol");
  });

  it("uses Auto / Approve for me / Auto as the exact first-use permission defaults", () => {
    expect(newChatBornDefaults("claude")).toMatchObject({
      permissionMode: "auto",
      lastModeId: "auto",
    });
    expect(newChatBornDefaults("codex")).toMatchObject({
      permissionMode: "auto",
      lastModeId: "auto-edit",
    });
    expect(newChatBornDefaults("cursor")).toMatchObject({
      permissionMode: "auto",
      lastModeId: "auto",
    });
  });

  it("restores each agent's last exact permission choice in future chats", () => {
    rememberPermissionMode("claude", "accept-edits");
    rememberPermissionMode("codex", "ask");

    expect(newChatBornDefaults("claude")).toMatchObject({
      permissionMode: "auto",
      lastModeId: "accept-edits",
    });
    expect(newChatBornDefaults("codex")).toMatchObject({
      permissionMode: "tool-approval",
      lastModeId: "ask",
    });
    expect(newChatBornDefaults("cursor")).toMatchObject({
      permissionMode: "auto",
      lastModeId: "auto",
    });
  });

  // Bypass / Full access turn off the prompts that stand between an agent and
  // the machine. One chat's escape hatch must not silently become the posture
  // every later chat is born in — the composer's permission pill is icon-only
  // at rest, so an inherited escalation carries no visible label at all. The
  // escalation still applies to the chat that asked for it.
  it("keeps a danger escalation out of every future chat's birth posture", () => {
    rememberPermissionMode("claude", "accept-edits");
    rememberPermissionMode("claude", "bypass");
    rememberPermissionMode("codex", "full-access");
    rememberPermissionMode("cursor", "agent");

    expect(newChatBornDefaults("claude")).toMatchObject({
      permissionMode: "auto",
      lastModeId: "accept-edits",
    });
    expect(newChatBornDefaults("codex")).toMatchObject({
      permissionMode: "auto",
      lastModeId: "auto-edit",
    });
    expect(newChatBornDefaults("cursor")).toMatchObject({
      permissionMode: "auto",
      lastModeId: "auto",
    });
  });

  it("starts no other chat in Plan because one was left in it, and passes over one that was kept before", () => {
    for (const [agent, plan, before] of [["claude", "plan", "accept-edits"], ["codex", "read-only", "ask"], ["cursor", "plan", "auto"]] as const) {
      rememberPermissionMode(agent, before); rememberPermissionMode(agent, plan);
      for (const folder of ["/Users/me/repo", CLOUD_FOLDER]) expect(newChatBornDefaults(agent, folder), agent).toMatchObject({ lastModeId: before });
      setPermissionPreference(agent, plan);
      expect(newChatBornDefaults(agent).permissionMode, agent).toBe("auto");
    }
    setPermissionPreference("someone-elses", "plan"); expect(newChatBornDefaults("someone-elses").lastModeId).not.toBe("plan");
  });

  it("lets the explicit plan default override and then reveal remembered modes", () => {
    rememberPermissionMode("claude", "default");
    rememberPermissionMode("codex", "ask");
    setDefaultPlanMode(true);

    expect(newChatBornDefaults("claude")).toMatchObject({
      permissionMode: "plan",
      lastModeId: "plan",
    });
    // Local Codex offers no Plan row in its composer, so it keeps its own mode.
    expect(newChatBornDefaults("codex")).toMatchObject({
      permissionMode: "tool-approval",
      lastModeId: "ask",
    });
    expect(newChatBornDefaults("codex", "/Users/me/repo")).toMatchObject({
      permissionMode: "tool-approval",
      lastModeId: "ask",
    });
    // Cloud Codex offers Plan (its read-only mode).
    expect(newChatBornDefaults("codex", CLOUD_FOLDER)).toMatchObject({
      permissionMode: "plan",
      lastModeId: "read-only",
    });
    expect(newChatBornDefaults("claude", CLOUD_FOLDER)).toMatchObject({
      permissionMode: "plan",
      lastModeId: "plan",
    });
    expect(newChatBornDefaults("cursor")).toMatchObject({
      permissionMode: "plan",
      lastModeId: "plan",
    });

    setDefaultPlanMode(false);
    expect(newChatBornDefaults("claude")).toMatchObject({
      permissionMode: "tool-approval",
      lastModeId: "default",
    });
    expect(newChatBornDefaults("codex", CLOUD_FOLDER)).toMatchObject({
      permissionMode: "tool-approval",
      lastModeId: "ask",
    });
  });

  it("migrates legacy per-family stars to only the selected default agent", () => {
    hydrateModelsFromSettings({
      default_agent: "claude",
      favorites: { claude: "claude-sonnet-5[1m]", cursor: "grok-4.5-xhigh" },
    });
    expect(getFavoriteModel("claude")).toBe("claude-sonnet-5[1m]");
    expect(getFavoriteModel("cursor")).toBeNull();
  });

  it("does NOT forge a user star from a legacy `default` that matches the fallback", () => {
    // The mirror writes default = the EFFECTIVE favorite even when the user
    // never starred anything (and an all-null favorites table drops out of
    // the file). Hydrating that back must not turn the code-level fallback
    // into a durable user star — future defaultFavorites bumps must still
    // reach this user.
    hydrateModelsFromSettings({
      default: defaultFavoriteModelFor("claude"),
      default_agent: "claude",
    });
    expect(getDefaultAgentId()).toBe("claude");
    expect(getFavoriteModel("claude")).toBeNull();
    expect(effectiveFavoriteModel("claude")).toBe("claude-opus-5-5[1m]");
    // A legacy default that DIFFERS from the fallback is a real user pick —
    // it still seeds the star.
    hydrateModelsFromSettings({
      default: "claude-fable-5[1m]",
      default_agent: "claude",
    });
    expect(getFavoriteModel("claude")).toBe("claude-fable-5[1m]");
  });

  it("a favorites table wins over the legacy bare `default` for the same family", () => {
    hydrateModelsFromSettings({
      default: "claude-opus-4-8[1m]",
      default_agent: "claude",
      favorites: { claude: "claude-fable-5[1m]" },
    });
    expect(getDefaultAgentId()).toBe("claude");
    expect(getFavoriteModel("claude")).toBe("claude-fable-5[1m]");
  });

  it("hydrates exact-model effort/Fast memory without leaking it to a sibling", () => {
    hydrateModelsFromSettings({
      default: "gpt-6.2-sol",
      default_agent: "codex",
      model_preferences: [
        {
          agent: "codex",
          model: "gpt-6.2-sol",
          effort: "max",
          fast: true,
        },
        {
          agent: "codex",
          model: "gpt-6.2-astra",
          effort: "medium",
          fast: false,
        },
      ],
    });

    expect(newChatBornDefaults("codex")).toMatchObject({
      model: "gpt-6.2-sol",
      effort: "max",
      fast: true,
    });
    expect(resolveModelConfiguration("codex", "gpt-6.2-astra", null)).toEqual({
      effort: "medium",
      fast: false,
    });
  });

  it("hydrates exact permission memory and treats an explicit empty array as a clear", () => {
    hydrateModelsFromSettings({
      permission_preferences: [
        { agent: "claude", mode: "bypass" },
        { agent: "codex", mode: "ask" },
      ],
    });

    expect(newChatBornDefaults("claude")).toMatchObject({
      permissionMode: "danger",
      lastModeId: "bypass",
    });
    expect(newChatBornDefaults("codex")).toMatchObject({
      permissionMode: "tool-approval",
      lastModeId: "ask",
    });

    hydrateModelsFromSettings({ permission_preferences: [] });
    expect(newChatBornDefaults("claude")).toMatchObject({
      permissionMode: "auto",
      lastModeId: "auto",
    });
    expect(newChatBornDefaults("codex")).toMatchObject({
      permissionMode: "auto",
      lastModeId: "auto-edit",
    });
  });

  it("treats an explicit empty exact-model array as an authoritative clear", () => {
    setFavoriteModel("codex", "gpt-6.2-astra");
    setModelPreference("codex", "gpt-6.2-sol", {
      effort: "max",
      fast: true,
    });

    hydrateModelsFromSettings({ model_preferences: [] });

    expect(getDefaultAgentId()).toBeNull();
    expect(resolveModelConfiguration("codex", "gpt-6.2-sol", null)).toEqual({
      effort: "high",
      fast: false,
    });
  });

  it("round-trips an extension-provided default agent even when its model id overlaps a curated family", () => {
    hydrateModelsFromSettings({
      default_agent: "extension-agent",
      default: "gpt-6.2-sol",
      model_preferences: [],
    });

    expect(getDefaultAgentId()).toBe("extension-agent");
  });

  it("migrates legacy family effort/global Fast only onto the selected model", () => {
    hydrateModelsFromSettings({
      default: "gpt-6.2-sol",
      default_agent: "codex",
      default_fast_mode: true,
      codex: { default_thinking_level: "max" },
    });

    expect(newChatBornDefaults("codex")).toMatchObject({
      model: "gpt-6.2-sol",
      effort: "max",
      fast: true,
    });
    expect(resolveModelConfiguration("codex", "gpt-6.2-astra", null)).toEqual({
      effort: "high",
      fast: false,
    });
  });

  it.each([false, true])(
    "hydrates authoritative legacy effort/Fast with an existing cache: %s",
    (cached) => {
      if (cached) {
        setModelPreference("codex", "gpt-6.2-sol", { effort: "low" });
        setModelPreference("codex", "gpt-6.2-astra", { fast: true });
      }
      const legacy = {
        default: "gpt-6.2-sol",
        default_agent: "codex",
        default_fast_mode: true,
        claude_code: { default_effort_level: "max" },
        codex: { default_thinking_level: "max" },
      };

      hydrateModelsFromSettings(legacy, true);

      expect(newChatBornDefaults("codex")).toMatchObject({
        model: "gpt-6.2-sol",
        effort: "max",
        fast: true,
      });
      expect(newChatBornDefaults("claude")).toMatchObject({
        effort: "medium",
        fast: false,
      });
      expect(resolveModelConfiguration("claude", "claude-opus-5[1m]", null).effort).toBe("max");
      expect(resolveModelConfiguration("codex", "gpt-6.2-astra", null)).toEqual(
        {
          effort: "high",
          fast: false,
        },
      );

      hydrateModelsFromSettings(legacy, true);
      expect(newChatBornDefaults("codex")).toMatchObject({
        effort: "max",
        fast: true,
      });

      hydrateModelsFromSettings({ ...legacy, model_preferences: [] }, true);
      expect(newChatBornDefaults("codex")).toMatchObject({
        effort: "high",
        fast: false,
      });
    },
  );

  it("moves local legacy values once, then clears their migration inputs", () => {
    setFavoriteModel("codex", "gpt-6.2-sol");
    setSetting("default-effort-by-family", { codex: "max" });
    setSetting("default-fast-mode", true);

    expect(newChatBornDefaults("codex")).toMatchObject({
      model: "gpt-6.2-sol",
      effort: "max",
      fast: true,
    });
    expect(getSetting("default-effort-by-family", { codex: "stale" })).toEqual(
      {},
    );
    expect(getSetting("default-fast-mode", true)).toBe(false);
  });

  it("does not let an early default read mask durable legacy settings hydration", () => {
    expect(newChatBornDefaults("codex")).toMatchObject({
      effort: "max",
      fast: false,
    });

    hydrateModelsFromSettings({
      default: "gpt-6.2-sol",
      default_agent: "codex",
      default_fast_mode: true,
      codex: { default_thinking_level: "max" },
    });

    expect(newChatBornDefaults("codex")).toMatchObject({
      effort: "max",
      fast: true,
    });
  });

  it("does not discard another family's legacy effort before that family migrates", () => {
    setSetting("default-effort-by-family", { claude: "max" });

    expect(newChatBornDefaults("codex").effort).toBe("max");
    expect(newChatBornDefaults("claude").effort).toBe("medium");
    expect(resolveModelConfiguration("claude", "claude-opus-5[1m]", null).effort).toBe("max");
  });

  // Migration is ONE-SHOT: the marker it writes makes every later call a no-op,
  // and it clears the whole legacy map. A family left unmigrated in that single
  // pass therefore loses its value permanently — Claude's Max silently became
  // High for anyone whose default agent was Codex.
  it("migrates every family's legacy effort in the one pass it gets", () => {
    setSetting("default-effort-by-family", { claude: "max", codex: "low" });

    expect(newChatBornDefaults("codex").effort).toBe("max");
    expect(newChatBornDefaults("claude").effort).toBe("medium");
    expect(resolveModelConfiguration("codex", "gpt-5.6-sol", null).effort).toBe("low");
    expect(resolveModelConfiguration("claude", "claude-opus-5[1m]", null).effort).toBe("max");
    expect(getSetting("default-effort-by-family", { codex: "stale" })).toEqual(
      {},
    );
  });

  it("migrates every family's durable legacy effort from settings.toml", () => {
    hydrateModelsFromSettings({
      default: "gpt-6.2-sol",
      default_agent: "codex",
      claude_code: { default_effort_level: "max" },
      codex: { default_thinking_level: "low" },
    });

    expect(newChatBornDefaults("codex").effort).toBe("low");
    expect(newChatBornDefaults("claude").effort).toBe("medium");
    expect(resolveModelConfiguration("claude", "claude-opus-5[1m]", null).effort).toBe("max");
  });

  // The legacy effort belongs to the family's own selected model, never to
  // whichever model the migrating family happened to be on.
  it("lands each migrated family's effort on that family's own model", () => {
    setFavoriteModel("claude", "claude-sonnet-5[1m]");
    setSetting("default-effort-by-family", { claude: "max", codex: "low" });

    newChatBornDefaults("codex");

    expect(
      resolveModelConfiguration("claude", "claude-sonnet-5[1m]", null),
    ).toEqual({ effort: "max", fast: false });
    expect(
      resolveModelConfiguration("claude", "claude-opus-5[1m]", null),
    ).toEqual({ effort: "high", fast: false });
  });

  it("merges a first interactive change with unmigrated legacy state", () => {
    setSetting("default-effort-by-family", { codex: "max" });
    setSetting("default-fast-mode", true);

    rememberModelConfiguration("codex", "gpt-5.6-sol", { fast: false });

    expect(getModelPreference("codex", "gpt-5.6-sol")).toEqual({ effort: "max", fast: false });
  });
});

describe("default agent — deterministic connected-provider preference", () => {
  beforeEach(() => installLocalStorage());
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  // authenticated:true is the strongest isRunnableAgent() branch — enough
  // to make the fake pass the runnable filter without provider-prefs state.
  const agent = (id: string): BridgeRegistryAgent =>
    ({ id, name: id, authenticated: true }) as unknown as BridgeRegistryAgent;

  it("prefers Claude over Codex over Cursor regardless of registry order", () => {
    expect(getDefaultAgentId()).toBeNull();
    expect(
      pickDefaultAgentId([agent("codex"), agent("claude"), agent("cursor")]),
    ).toBe("claude");
    expect(pickDefaultAgentId([agent("cursor"), agent("claude")])).toBe(
      "claude",
    );
    expect(pickDefaultAgentId([agent("cursor"), agent("codex")])).toBe("codex");
    expect(pickDefaultAgentId([agent("claude"), agent("codex")])).toBe("claude");
    expect(pickDefaultAgentId([agent("codex")])).toBe("codex");
    expect(pickDefaultAgentId([agent("cursor")])).toBe("cursor");
    expect(pickDefaultAgentId([agent("claude")])).toBe("claude");
  });

  it("prefers a confirmed connection over an unavailable auth probe", () => {
    const uncertain = { ...agent("codex"), installed: true, authenticated: undefined, authenticationUnavailableReason: "Probe unavailable" };
    expect(pickDefaultAgentId([uncertain, agent("claude")])).toBe("claude");
    expect(pickAgentForNewChat([uncertain, agent("claude")])?.id).toBe("claude");
  });

  it("ignores legacy enable preferences when choosing connected agents", () => {
    localStorage.setItem(
      "zeros.agent.enabledAgents",
      JSON.stringify({ ids: ["cursor"] }),
    );

    expect(
      pickDefaultAgentId([agent("codex"), agent("claude"), agent("cursor")]),
    ).toBe("claude");
  });

  it("honors an explicit default over provider priority", () => {
    setDefaultAgentId("cursor");
    expect(getFavoriteSelection()).toEqual({ agentId: "cursor", model: null });
    expect(
      pickDefaultAgentId([agent("codex"), agent("claude"), agent("cursor")]),
    ).toBe("cursor");
  });

  it("falls back to provider priority when the explicit provider is absent", () => {
    setDefaultAgentId("cursor");
    expect(pickDefaultAgentId([agent("claude"), agent("codex")])).toBe("claude");
  });

  it("degrades deterministically for unknown runnable agents", () => {
    expect(pickDefaultAgentId([agent("other-b"), agent("other-a")])).toBe(
      "other-b",
    );
  });

  it("does not let an old curated default shadow an extension-provided default", () => {
    setDefaultAgentId("cursor");
    setDefaultAgentId("extension-agent");

    expect(getDefaultAgentId()).toBe("extension-agent");
    expect(pickDefaultAgentId([agent("codex"), agent("extension-agent")])).toBe(
      "extension-agent",
    );
  });
});
