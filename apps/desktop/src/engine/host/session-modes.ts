import type { HostSessionProvider } from "./agent-sessions";
import type { HOST_SESSION_PROVIDERS } from "./operation-params";

/**
 * A permission mode a chat may run in on a host, under the name Local gives it.
 * `free`: it acts without asking about everything, so only somebody with the full terminal here may use it.
 * `open`: the agent's own sandbox and what closes it off here are left out, as in Local.
 * `runs`: the agent has no such mode of its own. It runs in this one, and the host answers what it asks.
 */
export interface HostMode { readonly id: string; readonly name: string; readonly free?: true; readonly open?: true; readonly runs?: string }

/**
 * Codex's Read-Only isn't offered.
 * Cursor has no sandbox of its own, so its Auto differs from Full access only by Cursor's own check.
 */
const MODES = {
  claude: [
    { id: "default", name: "Manual" }, { id: "plan", name: "Plan" },
    { id: "accept-edits", name: "Accept Edits", free: true }, { id: "auto", name: "Auto", free: true }, { id: "bypass", name: "Bypass", free: true, open: true },
  ],
  codex: [{ id: "ask", name: "Ask for approval" }, { id: "auto-edit", name: "Approve for me", free: true }, { id: "full-access", name: "Full access", free: true, open: true }],
  opencode: [{ id: "build", name: "Build" }, { id: "plan", name: "Plan" }, { id: "bypass", name: "Full access", free: true, runs: "build" }],
  antigravity: [{ id: "default", name: "Ask first" }, { id: "bypass", name: "Full access", free: true, runs: "default" }],
  cursor: [{ id: "ask", name: "Ask First" }, { id: "plan", name: "Plan" }, { id: "auto", name: "Auto", free: true, open: true }, { id: "agent", name: "Full access", free: true, open: true }],
} as const satisfies Record<(typeof HOST_SESSION_PROVIDERS)[number], readonly HostMode[]>;

/** The one that asks before it changes a file or runs a command. */
export const HOST_ASK_MODES = { claude: "default", codex: "ask", opencode: "build", antigravity: "default", cursor: "ask" } as const satisfies Record<HostSessionProvider, string>;
/** What a chat may have saved or an app may ask for. Whether it can be chosen here is another question. */
export const HOST_MODE_IDS = ["default", "plan", "ask", "read-only", "accept-edits", "auto", "bypass", "auto-edit", "full-access", "build", "agent"] as const;
/** In which mode somebody's first chat with an agent starts, when they may use it: Local's own first choice. */
const FIRST: Partial<Record<HostSessionProvider, string>> = { claude: "auto", codex: "auto-edit", cursor: "auto" };

export const hostMode = (provider: string | null, modeId: string | null): HostMode | undefined =>
  (MODES as Record<string, readonly HostMode[]>)[provider ?? ""]?.find(mode => mode.id === modeId);
/** Whether an agent opens a pull request without asking in this mode, as Local's does with `gh`. Accept Edits is about files here. */
export const publishesUnasked = (provider: string | null, modeId: string | null): boolean => !!hostMode(provider, modeId)?.free && modeId !== "accept-edits";
/** What somebody may choose, with or without the full terminal. */
export const hostModes = (provider: HostSessionProvider, free: boolean): readonly HostMode[] => MODES[provider].filter((mode: HostMode) => free || !mode.free);
/** What the agent itself is told to run in. */
export const nativeMode = (mode: HostMode): string => mode.runs ?? mode.id;

/** The mode of somebody's new chat: the one they used last with this agent, or Local's first one. Null: the one that asks. */
export function firstMode(provider: HostSessionProvider, free: boolean, last: string | null): string | null {
  const mode = hostMode(provider, last ?? FIRST[provider] ?? null);
  return mode && (free || !mode.free) && mode.id !== HOST_ASK_MODES[provider] ? mode.id : null;
}
