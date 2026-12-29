/** Engine -> Electron main, over the private control line: a pull request's checks failed. */
export const FAILED_CHECKS_MESSAGE = "pr.checksFailed";
/** Engine -> Electron main: `text` for the log, at debug level. */
export const ENGINE_DEBUG_MESSAGE = "engine.debug";

export interface FailedChecks {
  /** The pull request and its commit: one notification each. */
  commit: string;
  prNumber: number;
  checks: string[];
  /** Every Local workspace with this pull request; a click opens the first. */
  workspaces: Array<{ id: string; name: string }>;
}

/** Every word a person reads about this outside the window. */
export const failedChecksText = ({ prNumber, checks }: Pick<FailedChecks, "prNumber" | "checks">): string =>
  checks.length === 1 ? `Check failed on #${prNumber}: ${checkName(checks[0]!)}` : `${checks.length} checks failed on #${prNumber}`;

const NAME_CHARS = 80;
/** A check's name is whatever its author typed: one line, without characters that reorder or hide text. */
function checkName(name: string): string {
  const line = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();
  const characters = [...line];
  return characters.length > NAME_CHARS ? `${characters.slice(0, NAME_CHARS - 1).join("").trimEnd()}…` : line;
}

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

export function parseFailedChecks(value: unknown): FailedChecks | null {
  if (!value || typeof value !== "object" || (value as { type?: unknown }).type !== FAILED_CHECKS_MESSAGE) return null;
  const { commit, prNumber, checks, workspaces } = value as Record<string, unknown>;
  if (!isText(commit, 400) || typeof prNumber !== "number" || !Number.isSafeInteger(prNumber) || prNumber < 1 ||
    !Array.isArray(checks) || checks.length === 0 || !checks.every((name) => isText(name, 1_000)) ||
    !Array.isArray(workspaces) || workspaces.length === 0) return null;
  const named = workspaces.flatMap((workspace: { id?: unknown; name?: unknown } | null) =>
    isText(workspace?.id, 256) && isText(workspace.name, 1_000) ? [{ id: workspace.id, name: workspace.name }] : []);
  return named.length === workspaces.length ? { commit, prNumber, checks, workspaces: named } : null;
}
