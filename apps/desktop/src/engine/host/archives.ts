import type { RemoteArchiveQuestion, RemoteWorkspaceArchiveResult, RemoteWorkspaceRestoreResult } from "@zeros/protocol/remote-archive";
import type { RemotePerson } from "@zeros/protocol/remote-authority";
import type { RemoteWorkspaceBinding } from "@zeros/protocol/remote-host";
import { answeredScript, archiveHash as questionName } from "../git/archive-script-question";
import { getWorkspaceMeta, SETUP_RESTORE_KEY } from "../git/state";
import { GitError, isGitError } from "../git/errors";
import type { HostWorkspaceBindings } from "./bindings";
import { ArchiveFailure, lossIn, type ArchiveHow, type ArchiveScript, type HostCheckoutArchive } from "./checkout-archive";

export interface ArchiveRequest {
  binding: RemoteWorkspaceBinding;
  /** The questions this person said yes to. */
  confirmed: readonly string[];
  keepBranch?: true;
  details?: true;
  checkOnly?: true;
  /** Whether they may archive it now. Never waits. */
  allowed(): boolean;
  /** Whose work runs there beside their own. */
  others(): { person: RemotePerson; agent: boolean }[];
  /** How the repository's script runs for them, true once it passed. Null: they may not run scripts there. */
  script(): Promise<((script: ArchiveScript) => Promise<boolean>) | null>;
}

const LOOK_MS = 100;
/** A closed space that somebody holds open ends after 30 seconds. */
const QUIET_MS = 40_000;

/** Somebody's work started there after the last look. */
class SomebodyCame extends Error {}

const failureOf = (error: unknown): unknown => !isGitError(error) ? error
  : new ArchiveFailure(error.context?.requiredArchiveScript ? "archive-script-required" : error.code === "CONTAINMENT_TEARDOWN_FAILED" ? "archive-busy" : "archive-checkout");

/**
 * Archives workspaces of this host and brings them back, one step at a time for each. Before anything of a workspace
 * goes, it is gone for every app, so nothing new can start in it, and what ran there has ended.
 */
export class HostArchives {
  private readonly running = new Map<string, Promise<unknown>>();
  /** Whose work each question named. A yes covers all of them, also once some have finished. */
  private readonly asked = new Map<string, readonly string[]>();
  private stopping = false;

  constructor(private readonly deps: {
    identity: { hostId: string; profileId: string };
    bindings: HostWorkspaceBindings;
    checkouts: HostCheckoutArchive;
    /** Ends what runs there. Nobody has access to it any more. */
    end(nativeWorkspaceId: string): Promise<void>;
    inUse(nativeWorkspaceId: string): boolean;
    endScripts(): void;
  }) {
    const { hostId, profileId } = deps.identity;
    for (const binding of deps.bindings.list(hostId, profileId))
      if (deps.checkouts.since(binding.nativeWorkspaceId) !== null) deps.bindings.setAway(binding, "archived");
  }

  get busy(): boolean { return this.running.size > 0; }
  busyIn(native: string): boolean { return this.running.has(native); }
  binding(workspaceId: string): RemoteWorkspaceBinding | undefined { return this.deps.bindings.known(workspaceId); }
  list(): RemoteWorkspaceBinding[] { return this.deps.bindings.listAway(this.deps.identity.hostId, this.deps.identity.profileId); }
  view(native: string) { return this.deps.checkouts.view(native); }

  /** Whoever comes second waits: an "Undo" for the archive it undoes. */
  private async inTurn<T>({ nativeWorkspaceId: native }: RemoteWorkspaceBinding, work: () => Promise<T>): Promise<T> {
    for (let first = this.running.get(native); first; first = this.running.get(native)) await first.catch(() => undefined);
    if (this.stopping) throw new ArchiveFailure("access-changed");
    const own = work().finally(() => { this.running.delete(native); });
    this.running.set(native, own);
    return own;
  }

  archive(request: ArchiveRequest): Promise<RemoteWorkspaceArchiveResult> {
    return this.inTurn(request.binding, async () => {
      const { workspaceId, nativeWorkspaceId: native } = request.binding, { checkouts } = this.deps;
      const remoteAnswer = { workspaceId, confirmed: request.confirmed };
      answeredScript({ workspaceId: native, remoteAnswer });
      if (checkouts.since(native) !== null) {
        await checkouts.settle(request.binding).catch(() => { throw new ArchiveFailure("archive-unfinished"); });
        return { workspaceId, archivedAt: checkouts.since(native)! };
      }
      const { command, required } = checkouts.script(native), script = command ? await request.script() : null;
      if (required && !script) throw new ArchiveFailure("archive-script-required");
      let how: ArchiveHow = { remoteAnswer, ...(request.keepBranch && { keepBranch: true }) };
      for (;;) {
        const ask = this.asks(request);
        if (ask) return { workspaceId, ask };
        try {
          if (request.checkOnly) {
            await checkouts.check(request.binding, how);
            return { workspaceId, checked: true };
          }
          return { workspaceId, ...await this.leave(request, how, script) };
        } catch (error) {
          if (error instanceof SomebodyCame) continue;
          const loss = lossIn(workspaceId, error, request.details);
          if (!loss) throw failureOf(error);
          if (!request.confirmed.includes(loss.question.confirm)) return { workspaceId, ask: loss.question };
          how = { ...how, ...loss.how };
        }
      }
    });
  }

  private asks({ binding, others, confirmed }: ArchiveRequest): RemoteArchiveQuestion | null {
    const people = others(), accounts = people.map(({ person }) => person.accountId).sort();
    if (confirmed.some(name => { const agreed = this.asked.get(name); return agreed && accounts.every(id => agreed.includes(id)); }) || !people.length) return null;
    const confirm = questionName("people", binding.workspaceId, accounts);
    this.asked.set(confirm, accounts);
    if (this.asked.size > 200) this.asked.delete(this.asked.keys().next().value!);
    return { kind: "people", people: people.slice(0, 20), confirm };
  }

  private async leave(request: ArchiveRequest, how: ArchiveHow, script: ((script: ArchiveScript) => Promise<boolean>) | null) {
    const { binding } = request, { nativeWorkspaceId: native } = binding, { bindings, checkouts, end } = this.deps;
    let left = false;
    try {
      return await checkouts.archive(binding, how, script && (async found => {
        const passed = await script(found).finally(() => this.quiet(native));
        if (!passed) throw new ArchiveFailure("archive-script-failed");
      }), async () => {
        if (this.stopping || !request.allowed()) throw new ArchiveFailure("access-changed");
        if (this.asks(request)) throw new SomebodyCame();
        checkouts.begin(native, how);
        left = true;
        bindings.setAway(binding, "archived");
        await end(native);
        await this.quiet(native);
      });
    } catch (error) {
      if (!left) throw error;
      if (await checkouts.undo(binding).catch(() => false)) {
        bindings.setAway(binding, null);
        throw error;
      }
      return { archivedAt: await checkouts.finish(binding).catch(() => { throw new ArchiveFailure("archive-unfinished"); }) };
    }
  }

  private async quiet(native: string): Promise<void> {
    for (let waited = 0; this.deps.inUse(native); waited += LOOK_MS) {
      // An optional script's own failure never stops an archive. This does: a program still has the folder.
      if (waited >= QUIET_MS) throw new GitError({ code: "CONTAINMENT_TEARDOWN_FAILED", message: "Something in this workspace still runs." });
      await new Promise(done => setTimeout(done, LOOK_MS));
    }
  }

  restore({ binding, allowed, full, alone }: { binding: RemoteWorkspaceBinding; allowed(): boolean; full(): boolean; alone: boolean }): Promise<RemoteWorkspaceRestoreResult> {
    return this.inTurn(binding, async () => {
      const { workspaceId, nativeWorkspaceId: native } = binding, { bindings, checkouts } = this.deps;
      if (!allowed()) throw new ArchiveFailure("access-changed");
      if (checkouts.since(native) === null) {
        const setupRestoreId = getWorkspaceMeta(native, SETUP_RESTORE_KEY);
        return { workspaceId, branch: checkouts.branch(native), conflicts: 0, ...(setupRestoreId && { setupRestoreId }) };
      }
      if (full()) throw new ArchiveFailure("workspace-limit");
      bindings.setAway(binding, "returning");
      try {
        await checkouts.settle(binding);
        const back = await checkouts.restore(binding, alone);
        bindings.setAway(binding, null);
        return { workspaceId, ...back };
      } catch (error) {
        bindings.setAway(binding, "archived");
        throw error instanceof ArchiveFailure ? error : new ArchiveFailure("restore-failed");
      }
    });
  }

  /** Before anybody is let in: goes on with what the last run left half done. What it can't finish stays away, for "Restore" and the next start. */
  async recover(): Promise<void> {
    const away = this.list(), { bindings, checkouts } = this.deps;
    for (const binding of away) {
      try { if (await checkouts.recover(binding)) bindings.setAway(binding, null); }
      catch { console.error("This host could not finish archiving or restoring a workspace. Its chats and saved files are still there."); }
    }
    // It can take long, and nothing here waits for it.
    if (away.length) void checkouts.reclaim();
  }

  stop(): void {
    this.stopping = true;
    this.deps.endScripts();
  }

  async settled(): Promise<void> { while (this.running.size) await Promise.allSettled(this.running.values()); }
}
