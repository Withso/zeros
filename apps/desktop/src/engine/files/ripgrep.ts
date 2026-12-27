import { isAbsolute } from "node:path";

/** The product's search program, as the desktop hands it to the engine. */
export function ripgrepPathFromEnvironment(env: Readonly<Record<string, string | undefined>>): string | null {
  // Old desktops can still courier the previous environment name.
  const staged = env.ZEROS_RIPGREP_PATH?.trim() || env.ZEROS_ZSR_RIPGREP_PATH?.trim();
  return staged && isAbsolute(staged) ? staged : null;
}

/** The source dependency, for development: a compiled engine cannot resolve it. */
export async function sourceRipgrepPath(): Promise<string | null> {
  try {
    const spec = "@vscode/ripgrep";
    // CommonJS: a dynamic import may surface rgPath on the namespace or under `default`.
    const ripgrep = (await import(spec)) as { rgPath?: string; default?: { rgPath?: string } };
    return ripgrep.rgPath ?? ripgrep.default?.rgPath ?? null;
  } catch {
    return null;
  }
}
