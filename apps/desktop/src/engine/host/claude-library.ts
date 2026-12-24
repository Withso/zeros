import { pathToFileURL } from "node:url";
import { setClaudeLibrary } from "../agents/adapters/claude-sdk/library";
import { AgentInstallError, agentExecutable, agentFolder, installAgent, installedReleases, type InstallOptions } from "./agent-install";
import type { AgentRelease } from "./agent-releases";
import { verifiedRuntime } from "./installed-files";

declare const __ZEROS_CLAUDE_FROM_NPM__: boolean;
/** Whether this package holds nothing of Claude's maker. */
export const claudeFromNpm = () => typeof __ZEROS_CLAUDE_FROM_NPM__ !== "undefined" && __ZEROS_CLAUDE_FROM_NPM__;

const WORDS: Record<string, [string, string]> = {
  "no-space": ["There is no space left on this computer.", "Make some room"],
  "download-failed": ["It couldn't be loaded.", "Check that this computer reaches registry.npmjs.org"],
};
/** Said in the chat, and by `zeros agents install`. The other agents go on. */
export class ClaudeLibraryError extends Error {
  readonly inChat: string;
  constructor(cause: unknown) {
    const [what, step] = WORDS[cause instanceof AgentInstallError ? cause.failure : ""] ?? ["It couldn't be installed.", "Check that this account can write to .zeros-host in its home folder"];
    const text = `Claude needs its library from npm, by Anthropic. ${what} ${step}`;
    super(`${text}.`);
    this.name = "ClaudeLibraryError";
    this.inChat = `${text}, then send your message again.`;
  }
}

type Options = Pick<InstallOptions, "home" | "signal">;
/** Fetches it where it isn't there yet, as part of installing Claude. */
export async function fetchClaudeLibrary({ home, signal }: Options, needed = claudeFromNpm()): Promise<void> {
  if (needed) await installAgent("claude-library", { home, signal });
}

let loaded = false, loading: { done: Promise<void>; waiting: number; end: AbortController } | null = null;
/**
 * Loads Claude's library once, and fetches it first where it isn't there. A package that holds it needs nothing. Chats
 * that wait at the same time share one loading: a Stop ends only its own chat's wait, and the loading with the last one.
 */
export async function claudeLibrary({ home, signal }: Options, needed = claudeFromNpm()): Promise<void> {
  if (!needed || loaded) return;
  signal?.throwIfAborted();
  const end = new AbortController(), shared = loading ??= { done: load({ home, signal: end.signal }), waiting: 0, end };
  let leave = () => {};
  const left = new Promise<never>((_, reject) => { leave = () => reject(signal!.reason); });
  signal?.addEventListener("abort", leave, { once: true });
  shared.waiting++;
  try { await Promise.race([shared.done, left]); } finally {
    signal?.removeEventListener("abort", leave);
    if (!--shared.waiting && !loaded) {
      loading = null;
      shared.end.abort();
    }
  }
}
async function load(options: Options): Promise<void> {
  try { await take(options.home, (await installAgent("claude-library", options)).release); } catch (error) {
    if (options.signal?.aborted) throw error;
    // npm can be out of reach right after an update. The version before does until this host starts again.
    for (const release of await installedReleases(options.home, "claude-library")) if (await take(options.home, release).then(() => true, () => false)) return;
    throw new ClaudeLibraryError(error);
  }
}
async function take(home: string, release: AgentRelease): Promise<void> {
  const executable = agentExecutable(home, "claude-library", release);
  verifiedRuntime({ executable, sha256: release.executableSha256, files: { folder: agentFolder(home, "claude-library", release), sha256: release.filesSha256! } });
  setClaudeLibrary(await import(pathToFileURL(executable).href));
  loaded = true;
}
