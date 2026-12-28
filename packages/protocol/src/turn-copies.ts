import type { TurnFile } from "./turns";

export const TURN_FILE_LIMIT = 50_000_000;

/** Private checkpoint metadata. A missing stamp means the check failed. */
export interface SkippedFile {
  path: string;
  before?: string | null;
  after?: string | null;
}

/** A previously skipped path stays excluded even after shrinking, staging or deletion. */
export async function checkTurnFiles(
  others: string[], skipped: SkippedFile[], phase: "pre" | "post",
  stat: (path: string) => Promise<{ size: number; mtimeMs: number; ctimeMs: number; isFile(): boolean }>,
): Promise<string[]> {
  if (!others.length && !skipped.length) return [];
  const known = new Map(skipped.map(file => [file.path, file]));
  const paths = [...new Set([...others, ...known.keys()])];
  const deadline = Date.now() + 3_000;
  for (let i = 0; i < paths.length; i += 32) {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("File check timed out")), Math.max(0, deadline - Date.now()));
    });
    await Promise.all(paths.slice(i, i + 32).map(async path => {
      if (!path || path.endsWith("/")) return;
      const prior = known.get(path);
      let stamp: string | null | undefined;
      try {
        if (Date.now() >= deadline) throw new Error("File check timed out");
        const info = await Promise.race([stat(path), timeout]);
        if (!prior && (!info.isFile() || info.size <= TURN_FILE_LIMIT)) return;
        stamp = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") stamp = null;
      }
      if (prior) prior.after = stamp;
      else skipped.push({ path, before: phase === "pre" ? stamp : null, after: stamp });
    }));
    clearTimeout(timer!);
  }
  return skipped.map(file => file.path);
}

export function observedFiles(files: TurnFile[], skipped: SkippedFile[], authored?: ReadonlySet<string>): TurnFile[] {
  if (!skipped.length) return files;
  const visible = files.filter(file => !skipped.some(skip =>
    file.path === skip.path || file.path.startsWith(skip.path + "/")));
  if (!authored) return visible;
  for (const { path, before, after } of skipped) {
    if (!authored.has(path) || before === undefined || after === undefined || before === after) continue;
    // A small pre-image followed by a skipped file looks like a deletion to Git.
    const existed = before !== null || files.some(file => file.path === path);
    visible.push({ path, status: after === null ? "deleted" : existed ? "modified" : "added",
      additions: 0, deletions: 0, tooLarge: true });
  }
  return visible.sort((a, b) => a.path.localeCompare(b.path));
}

/** Even a turn with no attributed changes can protect a path authored in another turn. */
export function resettableSpan<T extends { files: TurnFile[]; skippedFiles?: SkippedFile[] }>(turns: T[]): T[] {
  const skipped = turns.flatMap(turn => turn.skippedFiles ?? []);
  return skipped.length ? turns.map(turn => ({ ...turn, files: observedFiles(turn.files, skipped) })) : turns;
}
