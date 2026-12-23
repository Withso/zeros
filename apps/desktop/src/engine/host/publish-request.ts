// What a pull request of a workspace would hold, and committing exactly that once its person pressed.
import { createHash } from "node:crypto";
import { runGit, runGitRead } from "../git/git-exec";
import { commit } from "../git/ops";

/** `changes` names every changed and new file. When it differs at the press, something else happened since the person read the card. */
export interface PublishFacts { head: string; changes: string; files: number; base: string }
export type PublishCommit = { state: "committed"; head: string } | { state: "changed" } | { state: "git-identity-missing" };

const read = async (cwd: string, args: string[]) => (await runGitRead(cwd, args, { timeoutMs: 15_000 })).stdout;

async function changes(cwd: string) {
  const rows = (await read(cwd, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"])).split("\0").filter(Boolean);
  return { files: rows.length, changes: createHash("sha256").update(rows.join("\0")).digest("hex") };
}

export async function publishFacts(cwd: string, base: string): Promise<PublishFacts> {
  return { head: (await read(cwd, ["rev-parse", "--verify", "HEAD"])).trim(), ...await changes(cwd), base: base.replace(/^(?:refs\/(?:heads|remotes\/origin)\/|origin\/)/, "") };
}

/** Runs under the checkout's Git lock and its person's Git name. `beforeSpawn` refuses once the checkout or their access changed. */
export async function commitEverything(cwd: string, workspaceId: string, message: string, seen: PublishFacts, beforeSpawn: () => void): Promise<PublishCommit> {
  const now = await publishFacts(cwd, seen.base);
  if (now.head !== seen.head || now.changes !== seen.changes) return { state: "changed" };
  if (!now.files) return { state: "committed", head: now.head };
  await runGit(cwd, ["add", "--all"], { beforeSpawn, timeoutMs: 60_000 });
  const { sha } = await commit({ workspaceId, message }, beforeSpawn);
  return { state: "committed", head: sha };
}
