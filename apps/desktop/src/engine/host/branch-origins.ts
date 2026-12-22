import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import path from "node:path";
import { runGitRead } from "../git/git-exec";

/** The newest part of a checkout's log. A branch made before that is known by what the host recorded. */
const HEAD_LOG_BYTES = 512 * 1024;
const FIRST_LINE_BYTES = 16 * 1024;
/** Other work gets a turn at least this often while logs are read for the first time. */
const TURN_MS = 8;
const MAX_KEPT = 8_192;

/** One line of a log. `key` is what one Git command writes in every log it touches. */
interface Entry { first: boolean; key: string; at: number; text: string }

export interface BranchOrigins {
  /** The branch a checkout has open, and those first made there. */
  at(checkout: string): { open: string | null; made: ReadonlySet<string> };
  /** The checkout a branch was made in, as far as Git's own logs prove it. */
  madeIn(name: string): string | undefined;
  /** When the branch that has this name now was made, in seconds. Null: Git no longer says. */
  created(name: string): number | null;
}

/** The Git folder every checkout of this repository shares. Its checkouts' logs are read before this answers. */
export async function sharedGitDir(root: string): Promise<string> {
  const common = (await runGitRead(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { timeoutMs: 15_000 })).stdout.trim();
  let since = performance.now();
  for (const id of folders(path.join(common, "worktrees"))) {
    opened(common, id);
    if (performance.now() - since < TURN_MS) continue;
    await new Promise<void>(resolve => { setImmediate(resolve); });
    since = performance.now();
  }
  return common;
}

/**
 * Whose each branch of a shared repository is, read from what Git writes
 * itself. Each checkout has its own log of the branches it opened, and each
 * branch a log that starts when it was made. One command writes both with the
 * same author and time, so a checkout that made a branch differs from one that
 * only opened it. A checkout is found from the repository's side: a file in
 * the checkout could name someone else's.
 */
export function branchOrigins(common: string): BranchOrigins {
  const logAt = (name: string) => path.join(common, "logs/refs/heads", ...name.split("/"));
  const starts = new Map<string, Entry | undefined>();
  /** How the branch that has this name now began, or nothing once Git dropped that. */
  const start = (name: string) => {
    if (!starts.has(name)) starts.set(name, safe(name) ? kept(logAt(name), "start", entries => entries.find(entry => entry.first)) : undefined);
    return starts.get(name);
  };
  const renamed = (name: string) => safe(name) ? kept(logAt(name), "end", entries => new Set(entries.flatMap(entry => entry.text.startsWith("Branch: renamed ") ? [entry.key] : []))) : undefined;
  const checkouts = new Map<string, { open: string | null; made: Set<string> }>(), makers = new Map<string, string>();
  for (const id of folders(path.join(common, "worktrees"))) {
    const admin = path.join(common, "worktrees", id), link = text(path.join(admin, "gitdir"), "end")?.trim();
    if (!link || path.basename(link) !== ".git") continue;
    const checkout = path.dirname(path.resolve(admin, link)), made = new Set<string>(), { moves, renames } = opened(common, id);
    const claim = (name: string) => { made.add(name); makers.set(name, checkout); };
    for (const [name, keys] of moves) {
      const began = start(name);
      if (began?.text.startsWith("branch: Created from ") && keys.has(began.key)) claim(name);
    }
    for (const [name, key] of renames) if (renamed(name)?.has(key)) claim(name);
    checkouts.set(checkout, { open: /^ref: refs\/heads\/(.+)$/.exec(text(path.join(admin, "HEAD"), "end")?.trim() ?? "")?.[1] ?? null, made });
  }
  return {
    at: checkout => checkouts.get(checkout) ?? { open: null, made: new Set() },
    madeIn: name => makers.get(name),
    created: name => start(name)?.at ?? null,
  };
}

/** Every branch a checkout moved to or renamed to, with the lines that say so. */
const opened = (common: string, id: string) => kept(path.join(common, "worktrees", id, "logs/HEAD"), "end", entries => {
  const moves = new Map<string, Set<string>>(), renames = new Map<string, string>();
  for (const { key, text } of entries) {
    const to = /^checkout: moving from \S+ to (\S+)$/.exec(text)?.[1];
    if (to) moves.set(to, (moves.get(to) ?? new Set()).add(key));
    const name = /^Branch: renamed refs\/heads\/\S+ to refs\/heads\/(\S+)$/.exec(text)?.[1];
    if (name) renames.set(name, key);
  }
  return { moves, renames };
});

const files = new Map<string, { stamp: string; value: unknown }>();
/** What a log says, read again only once the file changed. */
function kept<T>(file: string, part: "start" | "end", read: (entries: Entry[]) => T): T {
  let stamp = "";
  try {
    const { size, mtimeNs, ctimeNs, ino } = lstatSync(file, { bigint: true });
    stamp = `${ino} ${size} ${mtimeNs} ${ctimeNs}`;
  } catch { /* No log: nothing to read. */ }
  const key = `${part} ${file}`, known = files.get(key);
  if (known?.stamp === stamp) return known.value as T;
  const value = read(stamp ? entries(text(file, part) ?? "") : []);
  files.delete(key);
  files.set(key, { stamp, value });
  if (files.size > MAX_KEPT) files.delete(files.keys().next().value!);
  return value;
}

const safe = (name: string) => name.split("/").every(part => part !== "" && !part.startsWith(".")) && !name.includes("\\") && !name.includes("\0");

function folders(at: string): string[] {
  try { return readdirSync(at, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); } catch { return []; }
}

function entries(log: string): Entry[] {
  return log.split("\n").flatMap(line => {
    const found = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (.*) (\d+) [+-]\d{4}(?:\t(.*))?$/.exec(line);
    return found ? [{ first: /^0+$/.test(found[1]!), key: `${found[4]} ${found[2]} ${found[3]}`, at: Number(found[4]), text: found[5] ?? "" }] : [];
  });
}

function text(file: string, part: "start" | "end"): string | null {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch { return null; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const max = part === "start" ? FIRST_LINE_BYTES : HEAD_LOG_BYTES, from = part === "start" ? 0 : Math.max(0, stat.size - max), bytes = Buffer.alloc(Math.min(stat.size, max));
    let length = 0;
    for (let read = -1; read !== 0 && length < bytes.length; length += read) read = readSync(fd, bytes, length, bytes.length - length, from + length);
    return bytes.subarray(0, length).toString("utf8");
  } catch { return null; } finally { closeSync(fd); }
}
