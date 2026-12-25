import type { RemoteAgentModel, RemoteAgentSpeed } from "@zeros/protocol/remote-agents";

/** What a chosen model runs with. Left out, as its provider starts it. */
export type HostModelSettings = { effort?: string; speed?: Exclude<RemoteAgentSpeed, "off"> };
/** What is asked for beside a model: null, or `off`, as its provider starts it; left out, what the chat has. */
export type HostModelAsk = { effort?: string | null; speed?: RemoteAgentSpeed };

const settings = (effort: string | null | undefined, speed: RemoteAgentSpeed | undefined): HostModelSettings =>
  ({ ...(effort && { effort }), ...(speed && speed !== "off" && { speed }) });

/** What was asked for, and for the rest what the chat `had`. */
export const askedSettings = (had: HostModelSettings, ask: HostModelAsk): HostModelSettings =>
  settings(ask.effort === undefined ? had.effort : ask.effort, ask.speed ?? had.speed);

const CLAUDE_EFFORTS = ["max", "xhigh", "high", "medium", "low"];

/**
 * As far as this model has them, by Local's rules: Claude takes the highest effort below one it doesn't have, since an
 * organization can cap it, and a model that isn't ultrafast is fast.
 */
export function fittingSettings(provider: string, model: RemoteAgentModel | undefined, { effort, speed }: HostModelSettings): HostModelSettings {
  const efforts = model?.efforts ?? [], speeds = model?.speeds ?? [];
  const below = provider === "claude" && effort && CLAUDE_EFFORTS.includes(effort) ? CLAUDE_EFFORTS.slice(CLAUDE_EFFORTS.indexOf(effort)).find(name => efforts.includes(name)) : undefined;
  return settings(effort && efforts.includes(effort) ? effort : below, speed && [speed, "fast" as const].find(name => speeds.includes(name)));
}

export const sameSettings = (a: HostModelSettings, b: HostModelSettings) => a.effort === b.effort && a.speed === b.speed;

/** As the providers' Local adapters read them. */
export const settingsEnv = ({ effort, speed }: HostModelSettings): Record<string, string> => ({
  ...(effort && { ZEROS_THINKING_EFFORT: effort }), ...(speed && { ZEROS_FAST_MODE: "1" }), ...(speed === "ultrafast" && { ZEROS_SPEED: speed }),
});
