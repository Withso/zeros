import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import path from "node:path";
import { runGitRead } from "../git/git-exec";

/** The newest part of a log is enough: Git itself drops entries after 90 days. */
const MAX_LOG_BYTES = 4 * 1024 * 1024;
const FIRST_LINE_BYTES = 16 * 1024;

interface Entry { first: boolean; to: string; by: string; at: number; text: string }

export interface BranchOrigins {
  /** The branch a checkout has open, and those first made there. */
  at(checkout: string): { open: string | null; made: ReadonlySet<string> };
  /** The checkout a branch was made in, as far as Git's own logs prove it. */
  madeIn(name: string): string | undefined;
  /** When the branch that has this name now was made, in seconds. Null: Git no longer says. */
  created(name: string): number | null;
}

/** The Git folder every checkout of this repository shares. */
export const sharedGitDir = async (root: string): Promise<string> =>
  (await runGitRead(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { timeoutMs: 15_000 })).stdout.trim();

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
  /** How the branch that has this name now began: its log's first line, or nothing once Git dropped that. */
  const start = (name: string) => {
    if (!starts.has(name)) starts.set(name, safe(name) ? entries(logAt(name), "start").find(entry => entry.first) : undefined);
    return starts.get(name);
  };
  const checkouts = new Map<string, { open: string | null; made: Set<string> }>();
  const makers = new Map<string, string>();
  for (const id of folders(path.join(common, "worktrees"))) {
    const admin = path.join(common, "worktrees", id), link = text(path.join(admin, "gitdir"))?.trim();
    if (!link || path.basename(link) !== ".git") continue;
    const checkout = path.dirname(path.resolve(admin, link)), made = new Set<string>();
    for (const entry of entries(path.join(admin, "logs/HEAD"), "end")) {
      const moved = /^checkout: moving from \S+ to (\S+)$/.exec(entry.text)?.[1];
      const renamed = /^Branch: renamed refs\/heads\/\S+ to refs\/heads\/(\S+)$/.exec(entry.text)?.[1];
      const name = moved ?? renamed;
      if (!name) continue;
      const proof = moved ? start(name) : safe(name) ? entries(logAt(name), "end").reverse().find(other => other.text === entry.text) : undefined;
      if (proof && (renamed || proof.text.startsWith("branch: Created from ")) && proof.by === entry.by && proof.at === entry.at && proof.to === entry.to) {
        made.add(name);
        makers.set(name, checkout);
      }
    }
    checkouts.set(checkout, { open: /^ref: refs\/heads\/(.+)$/.exec(text(path.join(admin, "HEAD"))?.trim() ?? "")?.[1] ?? null, made });
  }
  return {
    at: checkout => checkouts.get(checkout) ?? { open: null, made: new Set() },
    madeIn: name => makers.get(name),
    created: name => start(name)?.at ?? null,
  };
}

const safe = (name: string) => name.split("/").every(part => part !== "" && !part.startsWith(".")) && !name.includes("\\") && !name.includes("\0");

function folders(at: string): string[] {
  try { return readdirSync(at, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); } catch { return []; }
}

function entries(file: string, part: "start" | "end"): Entry[] {
  return (text(file, part) ?? "").split("\n").flatMap(line => {
    const found = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (.*) (\d+) [+-]\d{4}(?:\t(.*))?$/.exec(line);
    return found ? [{ first: /^0+$/.test(found[1]!), to: found[2]!, by: found[3]!, at: Number(found[4]), text: found[5] ?? "" }] : [];
  });
}

function text(file: string, part: "start" | "end" = "end"): string | null {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch { return null; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const max = part === "start" ? FIRST_LINE_BYTES : MAX_LOG_BYTES, from = part === "start" ? 0 : Math.max(0, stat.size - max), bytes = Buffer.alloc(Math.min(stat.size, max));
    let length = 0;
    for (let read = -1; read !== 0 && length < bytes.length; length += read) read = readSync(fd, bytes, length, bytes.length - length, from + length);
    return bytes.subarray(0, length).toString("utf8");
  } catch { return null; } finally { closeSync(fd); }
}
