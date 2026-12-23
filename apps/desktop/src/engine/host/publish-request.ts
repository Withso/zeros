// What a pull request of a workspace would hold, and committing exactly that once its person pressed.
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import type { RemoteSomeFiles } from "@zeros/protocol/remote-github";
import { isSensitiveWorkspacePath } from "@zeros/protocol/workspace-paths";
import { checkoutPath } from "../../../shared/remote-checkout-contract";
import { GitError } from "../git/errors";
import { runGit, runGitRead } from "../git/git-exec";
import { commit } from "../git/ops";
import { operationInProgress } from "./checkout-merge";
import { pathspecsOnStdin } from "./checkout-pathspecs";
import { visible } from "./permission-text";

export interface PublishFacts {
  head: string; base: string;
  /** Every file of the commit, with its size and time. When it differs at the press, something else happened since the person read the card. */
  changes: string; files: number;
  /** New files of the commit, and those that stay out of it: the ones that Changes never shows, so that nobody would know. */
  added: string[]; leftOut: string[];
  /** Why nothing can be committed now. */
  blocked?: "operation-in-progress" | "private-files-staged";
}
export type PublishCommit = { state: "committed"; head: string } | { state: "changed" } | { state: "git-identity-missing" } | { state: "commit-refused"; why: string };

const UNMERGED = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const read = async (cwd: string, args: string[]) => (await runGitRead(cwd, args, { timeoutMs: 15_000 })).stdout;
const isPrivate = (name: string) => isSensitiveWorkspacePath(name, path.posix.normalize);

/** The first three by name. Of a long path its end, which says more. */
export const someFiles = (names: string[]): RemoteSomeFiles => ({ count: names.length, names: names.slice(0, 3).map(name => {
  const letters = Array.from(visible(name));
  return letters.length > 80 ? "…" + letters.slice(-79).join("") : letters.join("");
}) });

function version(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.size}:${stat.mtimeNs}` : "gone";
}

export async function publishFacts(cwd: string, base: string): Promise<PublishFacts> {
  const rows = (await read(cwd, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"])).split("\0").filter(Boolean)
    .map(row => ({ code: row.slice(0, 2), name: row.slice(3) }));
  const fresh = rows.filter(({ code }) => code === "??").map(({ name }) => name);
  // As in Changes. A repository inside this one ends with a slash.
  const leftOut = fresh.filter(name => isPrivate(name) || name.includes("\uFFFD") || !checkoutPath.safeParse(name).success), out = new Set(leftOut);
  const kept = rows.filter(({ code, name }) => code !== "??" || !out.has(name));
  const blocked = rows.some(({ code }) => UNMERGED.has(code)) || await operationInProgress(cwd) ? "operation-in-progress"
    : rows.some(({ code, name }) => code.includes("A") && isPrivate(name)) ? "private-files-staged" : undefined;
  return {
    head: (await read(cwd, ["rev-parse", "--verify", "HEAD"])).trim(), base: base.replace(/^(?:refs\/(?:heads|remotes\/origin)\/|origin\/)/, ""),
    changes: createHash("sha256").update(kept.map(({ code, name }) => `${code} ${name}\0${version(path.join(cwd, name))}`).join("\0")).digest("hex"),
    files: kept.length, added: fresh.filter(name => !out.has(name)), leftOut, ...(blocked && { blocked }),
  };
}

/** Runs under the checkout's Git lock and its person's Git name. `beforeSpawn` refuses once the checkout or their access changed. */
export async function commitEverything(cwd: string, workspaceId: string, message: string, seen: PublishFacts, beforeSpawn: () => void): Promise<PublishCommit> {
  const now = await publishFacts(cwd, seen.base);
  if (now.head !== seen.head || now.changes !== seen.changes || now.blocked) return { state: "changed" };
  if (!now.files) return { state: "committed", head: now.head };
  await runGit(cwd, ["add", "--update"], { beforeSpawn, timeoutMs: 60_000 });
  if (now.added.length) {
    // By name, so that nothing else that appears meanwhile comes along.
    const { args, input } = pathspecsOnStdin(now.added.map(name => `:(literal)${name}`));
    await runGit(cwd, ["add", ...args], { input, beforeSpawn, timeoutMs: 60_000 });
  }
  try {
    return { state: "committed", head: (await commit({ workspaceId, message }, beforeSpawn)).sha };
  } catch (error) {
    if (error instanceof GitError && error.code === "VALIDATION_FAILED") return { state: "commit-refused", why: error.message };
    throw error;
  }
}
