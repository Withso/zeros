import { closeSync, constants, existsSync, lstatSync, openSync } from "node:fs";
import path from "node:path";
import { isSensitiveWorkspacePath } from "@zeros/protocol/workspace-paths";
import { checkoutFileChanges, CheckoutRefused, CheckoutUncertain, MAX_TRANSFER_BYTES, type CheckoutFileChange, type CheckoutWrite } from "../../../shared/remote-checkout-contract";
import { repoPathOverlapsDesignRoot } from "../design/path-authority";
import { designDirectoriesAtRef, semanticDesignDirectories } from "../git/design-draft-guard";
import { runGitRead } from "../git/git-exec";
import { gitIndexFingerprint } from "../git/index-fingerprint";
import { clean, discardFiles, reset, restoreFrom } from "../git/restore";
import { discardHunk, inspectApplyPatchPaths, stageHunk, unstageHunk } from "../git/stage";
import { getWorkspace } from "../git/worktree";
import { digestAt, regularPath, trackedFiles } from "./checkout";
import { ancestor, listFiles, operationInProgress, resolve } from "./checkout-merge";
import { unpublished } from "./checkout-sequence";

export function isFileChange(request: CheckoutWrite): request is CheckoutFileChange {
  return Object.hasOwn(checkoutFileChanges, request.operation);
}

export async function touchesDesign(workspaceId: string, names: string[], source?: string) {
  const ws = getWorkspace(workspaceId);
  const dirs = await semanticDesignDirectories({ workspaceId, path: ws.path, repoRoot: ws.repoRoot });
  if (source) dirs.push(...await designDirectoriesAtRef(ws.path, source));
  return names.some(name => dirs.some(dir => repoPathOverlapsDesignRoot(name, dir)));
}

function reviewed(root: string, name: string, expected: string | null, openedAt: (fd: number, file: string) => boolean) {
  if (!regularPath(root, name, expected === null)) return false;
  const file = path.join(root, name);
  for (let dir = path.dirname(file); dir !== root; dir = path.dirname(dir)) {
    if (lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })) return false;
  }
  if (expected === null) return !lstatSync(file, { throwIfNoEntry: false });
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { return digestAt(fd, MAX_TRANSFER_BYTES) === expected && openedAt(fd, file); }
  finally { closeSync(fd); }
}

type Guard = (verify: () => boolean) => void;

export async function changeReviewedFiles(
  workspaceId: string, root: string, request: CheckoutFileChange, beforeSpawn: Guard,
  openedAt: (fd: number, file: string) => boolean, untracked: () => boolean, publisher: boolean,
) {
  if (!checkoutFileChanges[request.operation].safeParse(request.params).success || await operationInProgress(root)) return null;
  const head = await resolve(root, "HEAD");
  if (!head || await gitIndexFingerprint(root, undefined, head) !== request.params.expectedIndexFingerprint) return null;
  if (request.operation === "git.reset") {
    const { expectedHead, expectedTarget, mode } = request.params;
    if (expectedHead !== head || !await ancestor(root, expectedTarget, head) ||
        !await unpublished(root, expectedTarget + ".." + head, publisher)) return null;
    if (mode === "mixed") {
      const { stdout } = await runGitRead(root, ["diff", "--cached", "--name-only", "--no-renames", "-z", expectedTarget, "--"]);
      if (await touchesDesign(workspaceId, stdout.split("\0").filter(Boolean), expectedTarget)) return null;
    }
    await reset({ workspaceId, mode, ref: expectedTarget }, () => beforeSpawn(() => true));
    if (await resolve(root, "HEAD") !== expectedTarget) throw new CheckoutUncertain();
    return { sha: expectedTarget };
  }
  const params = request.params;
  const paths = "paths" in params ? params.paths : [params.path];
  const seen = "expectedDigests" in params ? params.expectedDigests : [params.expectedDigest];
  const source = "expectedSource" in params ? params.expectedSource : head;
  if (request.operation === "git.restore" && !await ancestor(root, source, head)) return null;
  if (request.operation === "git.clean") {
    if (!untracked()) throw new CheckoutRefused("untracked-files-not-granted");
    if (paths.some(name => isSensitiveWorkspacePath(name, path.posix.normalize))) return null;
    if (request.params.staged) {
      const name = paths[0]!;
      if (!(await trackedFiles(root, paths)).includes(name) ||
          (await runGitRead(root, ["ls-tree", "-z", head, "--", ":(literal)" + name])).stdout) return null;
    } else {
      const visible = new Set(await listFiles(root, ["--others", "--exclude-standard"], paths, false));
      if (paths.some(name => !visible.has(name))) return null;
    }
  } else {
    const tracked = new Set(await trackedFiles(root, paths));
    const absent = paths.filter(name => !tracked.has(name));
    if (absent.length) {
      if (request.operation !== "git.restore" || paths.some((name, i) => !tracked.has(name) && seen[i] !== null)) return null;
      // Restoring a child can remove a tracked file at a parent path, even if it is absent on disk.
      const parents = new Set<string>();
      for (const name of absent) {
        for (let parent = path.posix.dirname(name); parent !== "."; parent = path.posix.dirname(parent)) parents.add(parent);
      }
      if (parents.size && (await listFiles(root, [], [...parents], false)).some(name => parents.has(name))) return null;
      const specs = absent.map(name => ":(literal)" + name);
      if ((await runGitRead(root, ["ls-files", "-z", "--", ...specs])).stdout ||
          (await runGitRead(root, ["ls-tree", "-z", head, "--", ...specs])).stdout) return null;
    }
  }
  if (await touchesDesign(workspaceId, paths, source)) return null;
  const current = () => (request.operation !== "git.clean" || untracked()) &&
    paths.every((name, i) => reviewed(root, name, seen[i]!, openedAt));
  if (!current()) return null;
  const checked = () => beforeSpawn(current);
  if (request.operation === "git.clean") {
    const relative = paths.map(name => name.startsWith("-") ? "./" + name : name);
    if (request.params.staged) await discardFiles({ workspaceId, paths: relative }, checked);
    else await clean({ workspaceId, paths: relative, directories: false, confirm: true }, checked);
    if (paths.some(name => existsSync(path.join(root, name)))) throw new CheckoutUncertain();
    return { removed: paths };
  }
  if (request.operation === "git.discard" || request.operation === "git.restore") {
    // A literal pathspec can still name a directory in the source tree.
    const specs = paths.map(name => ":(literal)" + name);
    const { stdout } = await runGitRead(root, ["ls-tree", "-z", source, "--", ...specs]);
    const files = new Set(stdout.split("\0").flatMap(line => {
      const match = /^100(?:644|755) blob [0-9a-f]+\t(.+)$/.exec(line);
      return match ? [match[1]] : [];
    }));
    if (paths.some(name => !files.has(name))) return null;
    if (request.operation === "git.discard") await discardFiles({ workspaceId, paths }, checked);
    else {
      const { staged } = request.params;
      if (staged !== false && (await runGitRead(root, ["diff", "--cached", "--name-only", "-z", head, "--", ...specs])).stdout) return null;
      await restoreFrom({ workspaceId, paths, source, staged }, checked);
    }
  } else {
    const { patch, path: name } = request.params;
    // Git can ignore a contradictory diff --git header when the --- and +++ lines agree.
    const headers = patch.split("\n").filter(line => line.startsWith("diff --git "));
    if (headers.length && (headers.length !== 1 || headers[0] !== `diff --git a/${name} b/${name}`)) return null;
    const opts = { workspaceId, patch };
    const affected = await inspectApplyPatchPaths(opts);
    if (affected.length !== 1 || affected[0] !== name || /^(?:old mode|new mode|rename |copy |GIT binary patch|new file mode|deleted file mode)/m.test(patch)) return null;
    const flags = [...(request.operation === "git.discardHunk" ? [] : ["--cached"]), ...(request.operation === "git.stageHunk" ? [] : ["--reverse"])];
    await runGitRead(root, ["apply", "--check", ...flags], { input: patch.endsWith("\n") ? patch : patch + "\n" });
    const apply = request.operation === "git.stageHunk" ? stageHunk : request.operation === "git.unstageHunk" ? unstageHunk : discardHunk;
    await apply(opts, checked);
  }
  return { paths };
}
