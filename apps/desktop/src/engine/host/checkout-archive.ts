import { existsSync } from "node:fs";
import { z } from "zod";
import { ArchiveLossSchema, type ArchiveLoss, type REMOTE_ARCHIVE_FAILURES, type RemoteArchiveQuestion } from "@zeros/protocol/remote-archive";
import type { RemoteWorkspaceBinding } from "@zeros/protocol/remote-host";
import { archiveHash as questionName } from "../git/archive-script-question";
import { isGitError } from "../git/errors";
import { runGitRead } from "../git/git-exec";
import { assertHostWorkspacePath } from "../git/host-git-environment";
import { withWorkspaceGitMutation } from "../git/mutation-lock";
import { clearWorkspaceLifecycle, getWorkspaceById, getWorkspaceLifecycle, getWorkspaceMeta, SETUP_RESTORE_KEY, setWorkspaceMeta } from "../git/state";
import type { ArchiveOptions } from "../git/types";
import { archiveWorkspace, checkWorkspaceArchive, recoverWorkspaceLifecycleEntry, restoreWorkspace, restoreWorkspaceContext } from "../git/worktree";
import { lockedByOthers } from "../git/worktree-registry";
import { resolveArchiveScript } from "../settings/repo-scripts";
import type { HostWorkspaceRefs } from "./workspace-refs";

export class ArchiveFailure extends Error {
  constructor(readonly code: keyof typeof REMOTE_ARCHIVE_FAILURES | "access-changed" | "workspace-limit") { super(code); }
}

/** What the person who archives agreed to lose. */
const agreed = { keepBranch: z.literal(true).optional(), submodules: z.array(z.string()).optional(), unpushed: z.string().optional() };
export type ArchiveHow = z.infer<z.ZodObject<typeof agreed>> & { loss?: ArchiveLoss; remoteAnswer?: ArchiveOptions["remoteAnswer"] };
export type ArchiveScript = { command: string; timeoutMs: number };

/**
 * Written before the first thing a workspace feels of an archive or of its way back, and emptied after the last. In
 * between, the engine's own journal records each step. The next start goes on from there, forward: never by what it
 * finds in the folder alone.
 */
const NOTE = "host.archive.v1";
/** Which branch the workspace was on when it was archived. */
const BRANCH = "host.archive-branch.v1";
const noteSchema = z.discriminatedUnion("step", [
  z.strictObject({ step: z.literal("archive"), at: z.int(), ...agreed }),
  z.strictObject({ step: z.literal("restore"), at: z.int() }),
]);

/** What Local's archive refused to lose without a yes. `how`: that yes. */
export function lossIn(workspaceId: string, error: unknown, details = false): { question: RemoteArchiveQuestion; how: ArchiveHow } | null {
  const context = isGitError(error) ? error.context : undefined;
  if (Array.isArray(context?.unsavedSubmodules)) {
    const names = context.unsavedSubmodules as string[];
    const loss = ArchiveLossSchema.safeParse(context.archiveLoss).data;
    return { question: { kind: "submodules", names: names.slice(0, 5).map(name => name.slice(0, 1024)),
      more: Math.max(0, names.length - 5), ...(details && loss && { loss }), confirm: questionName("submodules", workspaceId, names, loss) },
      how: { submodules: names, loss } };
  }
  return typeof context?.unpushedHead === "string"
    ? { question: { kind: "unpushed", confirm: questionName("unpushed", workspaceId, context.unpushedHead) }, how: { unpushed: context.unpushedHead } } : null;
}

/** A host's checkouts on their way out and back: Local's own steps, around this host's proofs that a folder is the one it made. */
export class HostCheckoutArchive {
  constructor(private readonly deps: {
    /** The approved repository's folder, verified. */
    root(repositoryId: string): string | null;
    /** The workspace's folder while it is still the one this host made there. `repair`: also in the middle of a rebase, or on no branch. */
    proven(binding: RemoteWorkspaceBinding, repair?: boolean): Promise<string | null>;
    unpin(nativeWorkspaceId: string): void;
    /** The folder that came back is the one from now on. */
    pin(binding: RemoteWorkspaceBinding): void;
    /** Writes down whose the branch names are that were made in it, while its log can still tell. */
    keepBranches(binding: RemoteWorkspaceBinding): Promise<unknown>;
    /** Tells the branch that has this name now from another one that had it, or gets it later. */
    whichBranch(repositoryId: string, name: string): Promise<string>;
    refs: Pick<HostWorkspaceRefs, "record">;
    reclaim(): Promise<boolean>;
    now(): number;
  }) {}

  private note(native: string) {
    const saved = getWorkspaceMeta(native, NOTE);
    return saved ? noteSchema.parse(JSON.parse(saved)) : null;
  }

  /** When it was archived, or when that began. Null: it is there as always. */
  since(native: string): number | null {
    return getWorkspaceById(native)?.archivedAt ?? this.note(native)?.at ?? null;
  }

  view(native: string): { branch: string; title: string | null; archivedAt: number } | null {
    const row = getWorkspaceById(native), archivedAt = this.since(native);
    return row && archivedAt !== null ? { branch: row.branch, title: row.title ?? null, archivedAt } : null;
  }

  /** The repository's archive script, as this checkout has it. */
  script(native: string): { command: string; required: boolean } {
    const folder = getWorkspaceById(native)?.path;
    if (!folder || !existsSync(folder)) throw new ArchiveFailure("archive-checkout");
    try { return resolveArchiveScript(folder); } catch { throw new ArchiveFailure("archive-script-invalid"); }
  }

  branch(native: string): string { return getWorkspaceById(native)?.branch ?? ""; }

  begin(native: string, { loss: _loss, remoteAnswer: _answer, ...how }: ArchiveHow): void {
    setWorkspaceMeta(native, NOTE, JSON.stringify({ step: "archive", at: this.deps.now(), ...how }));
  }

  private options(native: string, how: ArchiveHow): ArchiveOptions {
    return {
      workspaceId: native, stashUncommitted: true, keepBranch: how.keepBranch, remoteAnswer: how.remoteAnswer,
      confirmedSubmodules: how.submodules, confirmedLoss: how.loss, confirmedUnpushedHead: how.unpushed,
    };
  }

  async check(binding: RemoteWorkspaceBinding, how: ArchiveHow) {
    if (!await this.deps.proven(binding)) throw new ArchiveFailure("archive-checkout");
    await checkWorkspaceArchive(this.options(binding.nativeWorkspaceId, how));
  }

  /** `stop` runs once every question about lost work is answered, and ends with nothing left running there. */
  async archive(binding: RemoteWorkspaceBinding, how: ArchiveHow, runScript: ArchiveOptions["runScript"], stop: () => Promise<void>) {
    const { nativeWorkspaceId: native } = binding, folder = await this.deps.proven(binding);
    if (!folder) throw new ArchiveFailure("archive-checkout");
    if (await lockedByOthers(getWorkspaceById(native)!.repoRoot, folder)) throw new ArchiveFailure("archive-locked");
    const { archivedAt, archiveScriptError, archiveScriptSkipped } = await archiveWorkspace({
      ...this.options(native, how), runScript,
    }, async () => {
      await stop();
      // A change that was let in before finishes first. Nobody gets in after it.
      await withWorkspaceGitMutation(folder, async () => {}, { scope: "worktree" });
      if (await this.deps.proven(binding) !== folder) throw new ArchiveFailure("archive-checkout");
      await this.deps.keepBranches(binding);
      setWorkspaceMeta(native, BRANCH, await this.deps.whichBranch(binding.repositoryId, this.branch(native)));
    });
    this.done(native);
    return { archivedAt, ...(archiveScriptError !== undefined ? { script: "failed" as const } : archiveScriptSkipped ? { script: "not-allowed" as const } : {}) };
  }

  /** An archive that didn't get to its end has to, before anything else. */
  async settle(binding: RemoteWorkspaceBinding): Promise<void> {
    if (this.note(binding.nativeWorkspaceId)?.step === "archive") await this.finish(binding);
  }

  /** The workspace goes on as before. False once its folder isn't there as it was. */
  async undo(binding: RemoteWorkspaceBinding): Promise<boolean> {
    const { nativeWorkspaceId: native } = binding;
    if (getWorkspaceById(native)?.archivedAt != null || !await this.deps.proven(binding, true)) return false;
    if (getWorkspaceLifecycle(native)?.operation === "archive") clearWorkspaceLifecycle(native);
    this.done(native);
    return true;
  }

  /** Finishes an archive that something ended, from its last note. No script starts: nobody is there whose right it would run under. */
  async finish(binding: RemoteWorkspaceBinding): Promise<number> {
    const { nativeWorkspaceId: native } = binding, row = this.own(binding), note = this.note(native), journal = getWorkspaceLifecycle(native);
    if (row.archivedAt == null) {
      if (note?.step !== "archive" || (journal && journal.operation !== "archive")) throw new ArchiveFailure("archive-unfinished");
      if (existsSync(row.path) && !await this.deps.proven(binding, true)) throw new ArchiveFailure("archive-unfinished");
      if (journal) await recoverWorkspaceLifecycleEntry(journal, row);
      else await this.archive(binding, note, null, async () => {});
    }
    this.done(native);
    return getWorkspaceById(native)!.archivedAt!;
  }

  /** `alone`: nobody else has work on this computer that a branch could show. */
  async restore(binding: RemoteWorkspaceBinding, alone: boolean): Promise<{ branch: string; conflicts: number; setupRestoreId?: string; branchWas?: "in-use" | "missing" }> {
    const { nativeWorkspaceId: native, repositoryId, workspaceId } = binding, row = this.own(binding);
    let setupRestoreId = row.archivedAt == null ? getWorkspaceMeta(native, SETUP_RESTORE_KEY) : undefined;
    let conflicts = 0, branchWas: "in-use" | "missing" | undefined;
    if (row.archivedAt != null) {
      const ref = "refs/heads/" + row.branch, found = (await runGitRead(row.repoRoot, ["for-each-ref", "--format=%(refname) %(objectname)", ref])).stdout.trim();
      const there = found.startsWith(ref + " ");
      // Its own branch is gone, and another one has the name: the commits on that may be a colleague's. A way back that had begun was past this.
      if (there && !alone && found !== `${ref} ${row.archivedHead}` && this.note(native)?.step !== "restore"
        && await this.deps.whichBranch(repositoryId, row.branch) !== getWorkspaceMeta(native, BRANCH))
        throw new ArchiveFailure("restore-branch-taken");
      setWorkspaceMeta(native, NOTE, JSON.stringify({ step: "restore", at: this.since(native) }));
      this.deps.unpin(native);
      try {
        const back = await restoreWorkspace(native);
        setupRestoreId = back.setupRestoreId;
        conflicts = back.conflicts.length;
        branchWas = back.branch !== row.branch ? "in-use" : there ? undefined : "missing";
        if (back.branch !== row.branch) this.deps.refs.record({ repositoryId, workspaceId }, "branch", back.branch);
      } catch (error) {
        // Nothing of it began. Otherwise the journal says where to go on.
        if (!getWorkspaceLifecycle(native) && getWorkspaceById(native)?.archivedAt != null) this.done(native);
        throw error;
      }
    }
    // Without them it is still the workspace, and their copy stays.
    await restoreWorkspaceContext(native).catch(() => console.warn("[archive] context copy not brought back"));
    this.deps.pin(binding);
    this.done(native);
    return { branch: getWorkspaceById(native)!.branch, conflicts, ...(setupRestoreId && { setupRestoreId }), ...(branchWas && { branchWas }) };
  }

  /** What the last run left half done. True: it is there as always again. */
  async recover(binding: RemoteWorkspaceBinding): Promise<boolean> {
    const step = this.note(binding.nativeWorkspaceId)?.step;
    if (step === "restore") return this.restore(binding, false).then(() => true);
    if (step === "archive") return this.finish(binding).then(() => false, async error => {
      if (await this.undo(binding)) return true;
      throw error;
    });
    return false;
  }

  /** Folders that an archive moved aside, and that nothing had the time to delete. */
  reclaim(): Promise<boolean> { return this.deps.reclaim(); }

  private own({ nativeWorkspaceId, repositoryId }: RemoteWorkspaceBinding) {
    const row = getWorkspaceById(nativeWorkspaceId), root = this.deps.root(repositoryId);
    if (!row || !root || row.repoRoot !== root) throw new ArchiveFailure("restore-failed");
    assertHostWorkspacePath(row.path);
    return row;
  }

  private done(native: string): void { setWorkspaceMeta(native, NOTE, ""); }
}
