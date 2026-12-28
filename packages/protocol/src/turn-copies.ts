import type { TurnFile } from "./turns";

export const TURN_FILE_LIMIT = 50_000_000;

/** Private checkpoint metadata. A missing stamp means the check failed. */
export interface SkippedFile {
  path: string;
  identity?: string;
  before?: string | null;
  after?: string | null;
}

/** Keep undecodable Git names as literal pathspec bytes. They cannot safely be
 * round-tripped through a renderer path or confused with a real U+FFFD. */
export function turnListing(bytes: Buffer, raw: Buffer[]) {
  const text = bytes.toString();
  if (!text.includes("\uFFFD")) return text.split("\0");
  const rows: string[] = [];
  for (let at = 0; at < bytes.length;) {
    const end = bytes.indexOf(0, at);
    if (end < 0) throw new Error("Incomplete file listing");
    const entry = bytes.subarray(at, end), row = entry.toString();
    if (Buffer.from(row).equals(entry)) rows.push(row);
    else if (row.startsWith("? ")) raw.push(entry.subarray(2));
    at = end + 1;
  }
  return rows;
}

export function turnAdd(excluded: string[], raw: Buffer[]) {
  const specs = excluded.map(path => `:(exclude,literal)${path}`);
  if (!raw.length) return { args: ["--", ".", ...specs], input: undefined };
  return { args: ["--pathspec-from-file=-", "--pathspec-file-nul"], input: Buffer.concat([
    Buffer.from([".", ...specs, ""].join("\0")),
    ...raw.flatMap(name => [Buffer.from(":(exclude,literal)"), name, Buffer.from([0])]),
  ]) };
}

/** Bound the whole turn across repositories. Above the limit rely on additions since the before-tree. */
export function savedUntracked(names: string[]): string[] | undefined {
  return names.length && names.length <= 2_000 ? names : undefined;
}

// The before-tree already includes small untracked files. Check those that
// became tracked as well as additions since that tree, even after a restart.
export function newlyTracked(tracked: string[], untracked: string[], additions: string): string[] {
  if (!untracked.length && !additions) return [];
  const candidates = new Set(untracked);
  for (const name of additions.split("\0")) candidates.add(name);
  return tracked.filter(name => candidates.has(name));
}

/** A previously skipped path stays excluded even after shrinking, staging or deletion. */
export async function checkTurnFiles(
  others: string[], skipped: SkippedFile[], phase: "pre" | "post",
  stat: (path: string) => Promise<{ dev?: number; ino?: number; size: number; mtimeMs: number; ctimeMs: number; isFile(): boolean }>,
): Promise<string[]> {
  if (!others.length && !skipped.length) return [];
  const known = new Map(skipped.map(file => [file.path, file]));
  const identities = new Set(skipped.map(file => file.identity).filter(Boolean));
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
      let identity: string | undefined;
      let stamp: string | null | undefined;
      try {
        if (Date.now() >= deadline) throw new Error("File check timed out");
        const info = await Promise.race([stat(path), timeout]);
        if (info.isFile() && info.ino) identity = `${info.dev}:${info.ino}`;
        if (!prior && !identities.has(identity) && (!info.isFile() || info.size <= TURN_FILE_LIMIT)) return;
        stamp = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") stamp = null;
      }
      if (prior) prior.after = stamp;
      else skipped.push({ path, identity, before: phase === "pre" ? stamp : null, after: stamp });
    }));
    clearTimeout(timer!);
  }
  return skipped.map(file => file.path).filter(Boolean);
}

export function observedFiles(files: TurnFile[], skipped: SkippedFile[], authored?: ReadonlySet<string>): TurnFile[] {
  if (!skipped.length) return files;
  const visible = files.filter(file => !skipped.some(skip =>
    !skip.path || file.path === skip.path || file.path.startsWith(skip.path + "/")));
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
  if (turns.some(turn => turn.skippedFiles !== undefined && !Array.isArray(turn.skippedFiles)) ||
      skipped.some(file => !file || typeof file.path !== "string" || !file.path))
    return turns.map(turn => ({ ...turn, files: [] }));
  return skipped.length ? turns.map(turn => ({ ...turn, files: observedFiles(turn.files, skipped) })) : turns;
}

export function resetCount(turns: { ord: number; files: TurnFile[]; skippedFiles?: SkippedFile[] }[], from: number) {
  const span = resettableSpan(turns.filter(turn => turn.ord >= from));
  return new Set(span.flatMap(turn => turn.files.map(file => file.path))).size;
}

export function skippedIdentities(turns: { skippedFiles?: SkippedFile[] }[]) {
  const identities = new Set<string>();
  for (const { skippedFiles } of turns) {
    if (!Array.isArray(skippedFiles)) continue;
    for (const file of skippedFiles) if (file?.identity) identities.add(file.identity);
  }
  return identities;
}
