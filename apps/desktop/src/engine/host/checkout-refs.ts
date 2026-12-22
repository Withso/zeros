import path from "node:path";
import { isSensitiveWorkspacePath } from "@zeros/protocol/workspace-paths";
import { checkoutPath, checkoutRefChanges, CheckoutUncertain, type CheckoutRefChange, type CheckoutWrite } from "../../../shared/remote-checkout-contract";
import { deleteBranch, moveLocalBranch } from "../git/branch";
import { semanticDesignDirectories } from "../git/design-draft-guard";
import { runGitRead } from "../git/git-exec";
import { gitIndexFingerprint } from "../git/index-fingerprint";
import { applyStash, deleteTag, dropStash, stashPop, stashSave } from "../git/ops";
import { getWorkspace } from "../git/worktree";
import { repoPathOverlapsDesignRoot } from "../design/path-authority";
import { regularPath } from "./checkout";
import { ancestor, operationInProgress, resolve, unmergedPaths } from "./checkout-merge";
import type { HostWorkspaceRefs } from "./workspace-refs";

export function isRefChange(request: CheckoutWrite): request is CheckoutRefChange {
  return Object.hasOwn(checkoutRefChanges, request.operation);
}

interface RefContext {
  workspaceId: string;
  nativeWorkspaceId: string;
  repositoryId: string;
  path: string;
  refs: HostWorkspaceRefs;
  untracked(): boolean;
  beforeSpawn(verify: () => boolean): void;
  watch(...refs: string[]): () => boolean;
  watchFiles(paths: string[]): () => boolean;
  renaming(from: string, to: string, head: string): void;
}

export async function changeOwnedRef(ctx: RefContext, request: CheckoutRefChange) {
  const { path: root, nativeWorkspaceId: workspaceId, refs } = ctx;
  const read = async (...args: string[]) => (await runGitRead(root, args, { timeoutMs: 15_000 })).stdout;
  if (!checkoutRefChanges[request.operation].safeParse(request.params).success || await operationInProgress(root)) return null;
  const head = await resolve(root, "HEAD");
  if (!head) return null;

  const params = request.params;
  if ("name" in params) {
    const { name, expectedTarget } = params;
    const kind = request.operation === "git.tagDelete" ? "tag" : "branch";
    const namespace = kind === "tag" ? "refs/tags/" : "refs/heads/";
    if (!refs.owns(ctx, kind, name)) return null;
    const to = "to" in params ? params.to : null;
    const ref = namespace + name;
    await read("check-ref-format", ref);
    if (to) await read("check-ref-format", namespace + to);
    const current = ctx.watch(ref, ...(to ? [namespace + to] : []));
    const target = await read("for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", ref);
    if (target !== ref + "\0" + expectedTarget + "\0\n") return null;
    const checked = () => {
      ctx.beforeSpawn(() => current() && refs.owns(ctx, kind, name));
      // Retire ownership before releasing the name. A crash must not give a later reuse to this workspace.
      refs.remove(ctx, kind, name);
    };
    if (kind === "tag") await deleteTag({ workspaceId, name }, checked);
    else {
      const held = (await read("worktree", "list", "--porcelain", "-z")).split("\0").includes("branch " + ref);
      const here = getWorkspace(workspaceId).branch === name;
      if (held && (!here || !to)) return null;
      if (to) {
        const names = (await read("for-each-ref", "--format=%(refname:strip=2)", namespace)).split("\n");
        if (names.some(other => other.toLowerCase() === to.toLowerCase())) return null;
        const remotes = (await read("for-each-ref", "--format=%(refname:strip=3)", "refs/remotes/")).split("\n");
        if (remotes.includes(name) || (await read("for-each-ref", "--format=%(upstream)", ref)).trim()) return null;
        await moveLocalBranch(root, name, to, () => {
          checked();
          if (here) ctx.renaming(name, to, head);
        });
        if (await resolve(root, namespace + to) !== expectedTarget) throw new CheckoutUncertain();
        refs.record(ctx, kind, to);
        return { name: to, sha: expectedTarget };
      }
      if (!await ancestor(root, expectedTarget, head)) return null;
      await deleteBranch({ workspaceId, branchName: name }, checked);
    }
    return { name, sha: expectedTarget };
  }

  const current = ctx.watch("refs/stash", "logs/refs/stash");
  const stack = async () => (await read("stash", "list", "--format=%H")).split("\n").filter(Boolean);
  const before = await stack();
  if ("expectedIndexFingerprint" in params && params.expectedIndexFingerprint !== await gitIndexFingerprint(root, undefined, head)) return null;
  if (!("expectedStash" in params)) {
    const ws = getWorkspace(workspaceId);
    const design = await semanticDesignDirectories({ workspaceId, path: root, repoRoot: ws.repoRoot });
    const changes = (await read("status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z")).split("\0")
      .filter(row => row && !design.some(dir => repoPathOverlapsDesignRoot(row.slice(3), dir)));
    const extra = changes.filter(row => row.startsWith("?? "));
    if (!changes.length || (extra.length && (!ctx.untracked() || extra.some(row => isSensitiveWorkspacePath(row.slice(3), path.posix.normalize))))) return null;
    const paths = changes.map(row => row.slice(3));
    if (paths.length > 50 || paths.join("").length > 8192 ||
        paths.some(name => !checkoutPath.safeParse(name).success || !regularPath(root, name, true))) return null;
    const filesCurrent = ctx.watchFiles(paths);
    const { stashRef } = await stashSave({ workspaceId, message: params.message }, {
      paths, includeUntracked: extra.length > 0,
      beforeSpawn: () => ctx.beforeSpawn(() => current() && filesCurrent() && (!extra.length || ctx.untracked())),
    });
    const after = await stack();
    if (after[0] !== stashRef || before.includes(stashRef) || after.length !== before.length + 1 ||
        before.some((sha, i) => sha !== after[i + 1]) || await resolve(root, stashRef + "^") !== head) throw new CheckoutUncertain();
    refs.record(ctx, "stash", stashRef);
    return { stashRef };
  }

  const stashRef = params.expectedStash;
  if (!refs.owns(ctx, "stash", stashRef) || before.filter(sha => sha === stashRef).length !== 1) return null;
  const owned = () => current() && refs.owns(ctx, "stash", stashRef);
  if (request.operation === "git.stashDrop") {
    await dropStash({ workspaceId, stashRef }, () => ctx.beforeSpawn(owned));
    refs.remove(ctx, "stash", stashRef);
    return { stashRef };
  }
  if (!("expectedHead" in params) || head !== params.expectedHead ||
      await read("status", "--porcelain=v1", "--untracked-files=no")) return null;
  const hasExtra = !!await resolve(root, stashRef + "^3") && !!await read("ls-tree", "-r", "--name-only", stashRef + "^3");
  if (hasExtra && !ctx.untracked()) return null;
  const pop = request.operation === "git.stashPop";
  const apply = pop ? stashPop : applyStash;
  await apply({ workspaceId, stashRef }, () => ctx.beforeSpawn(() => owned() && (!hasExtra || ctx.untracked())));
  const { conflicts, total, truncated } = await unmergedPaths(root);
  if (pop && !total) {
    if ((await stack()).includes(stashRef)) throw new CheckoutUncertain();
    refs.remove(ctx, "stash", stashRef);
  }
  return { stashRef, conflicts, truncated };
}
