import {
  gateBrowserRouteSettings,
  type AgentControlAvailability,
} from "@zeros/protocol/agent-control-rollout";
import {
  browserRouteSettings,
  resolveBrowserRoute,
  type AgentControlFamily,
  type BrowserRoute,
} from "@zeros/protocol/browser-tools";

import type { SettingsDoc } from "../../platform/bridge/workspace-bridge";

export const CLAUDE_CHROME_EXTENSION_URL =
  "https://chromewebstore.google.com/detail/claude/fcoeoabgfenejglbffodgkkbkcdhcgfn";
export const CLAUDE_CHROME_DOCS_URL = "https://code.claude.com/docs/en/chrome";

export type BrowserBooleanSetting = "enabled" | "claude_enabled" | "auto_open";
export type BrowserAgentFamily = AgentControlFamily;

export type BrowserUseSettingsValue = Record<BrowserBooleanSetting, boolean>;

export const BROWSER_SETTINGS_ROWS: Record<
  BrowserBooleanSetting,
  { label: string; hint?: string }
> = {
  enabled: {
    label: "Enable browser use",
    hint: "Agents can use the Zeros browser.",
  },
  claude_enabled: {
    label: "Use Claude Code with Chrome",
    hint: "Requires a Claude login and Chrome extension.",
  },
  auto_open: {
    label: "Open the Browser tab automatically",
  },
};

function browserTable(
  effective: SettingsDoc | null | undefined,
): Record<string, unknown> {
  return effective?.browser &&
    typeof effective.browser === "object" &&
    !Array.isArray(effective.browser)
    ? (effective.browser as Record<string, unknown>)
    : {};
}

// Use the engine's route table so the renderer reflects what the provider can actually use.
export function browserRoutesFromEffective(
  effective: SettingsDoc | null | undefined,
  availability: Pick<AgentControlAvailability, "zerosBrowser">,
): Record<BrowserAgentFamily, BrowserRoute> {
  const settings = gateBrowserRouteSettings(
    browserRouteSettings(browserTable(effective)),
    availability,
  );
  return {
    codex: resolveBrowserRoute("codex", settings),
    claude: resolveBrowserRoute("claude", settings),
    cursor: resolveBrowserRoute("cursor", settings),
  };
}

export function browserSettingsFromEffective(
  effective: SettingsDoc | null | undefined,
): BrowserUseSettingsValue {
  const browser = browserTable(effective);
  const routing = browserRouteSettings(browser);
  return {
    enabled: routing.enabled,
    claude_enabled: routing.claudeChrome,
    auto_open:
      typeof browser.auto_open === "boolean" ? browser.auto_open : true,
  };
}

export function browserSettingPatch(
  key: BrowserBooleanSetting,
  value: boolean,
): SettingsDoc {
  return { browser: { [key]: value } };
}

export function browserSettingIsManaged(
  sources: Record<string, unknown> | null | undefined,
  key: BrowserBooleanSetting,
): boolean {
  return sources?.[`browser.${key}`] === "managed";
}

// A settled edit yields only to a new matching snapshot or managed policy, not an intermediate write.
export function browserSettingSnapshotSupersedesPending(input: {
  key: BrowserBooleanSetting;
  value: boolean;
  settled: boolean;
  baseline: unknown;
  resolved: unknown;
}): boolean {
  if (
    !input.settled ||
    !input.resolved ||
    typeof input.resolved !== "object" ||
    input.resolved === input.baseline
  ) {
    return false;
  }
  const snapshot = input.resolved as {
    effective?: SettingsDoc;
    sources?: Record<string, unknown>;
  };
  if (browserSettingIsManaged(snapshot.sources, input.key)) return true;
  return (
    browserSettingsFromEffective(snapshot.effective)[input.key] === input.value
  );
}
