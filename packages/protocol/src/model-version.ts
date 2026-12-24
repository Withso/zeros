const numbers = (version: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())?.slice(1).map(Number);

/**
 * Whether the installed program is too old for a model (the catalog's `minCliVersion`).
 * Claude's library `0.3.N` ships Claude Code `2.1.N`, and a cloud worker reports the library's version.
 * An unknown version hides nothing: the provider answers for itself.
 */
export function modelNeedsNewerProgram(model: { minCliVersion?: string }, installedVersion: string | null | undefined): boolean {
  const needed = model.minCliVersion && numbers(model.minCliVersion), found = installedVersion && numbers(installedVersion);
  if (!needed || !found) return false;
  const installed = found[0] === 0 && found[1] === 3 ? [2, 1, found[2]!] : found;
  const at = needed.findIndex((part, index) => part !== installed[index]);
  return at >= 0 && installed[at]! < needed[at]!;
}
