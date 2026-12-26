import type { HostWorkspaceBindings } from "./bindings";
import type { RealHostEnginePort } from "./engine-port";

export type WorkspaceRemovalOptions = { deleteBranch: boolean; discardChanges: boolean };

/**
 * What `host workspaces remove` did, the same whether the running host or the
 * command itself held the profile. `busy`: a turn, terminal or removal still
 * uses the workspace, so nothing changed.
 */
export type WorkspaceRemovalOutcome =
  | { state: "removed"; branchRemoved: boolean | null }
  | { state: "not-retired" | "already-removed" | "options-changed" | "absent" | "busy" | "dirty" | "unmerged" | "unproven" | "incomplete" };

/** The owner's workspace commands, over a profile the caller holds. */
export class HostWorkspaceAdmin {
  private readonly removing = new Set<string>();

  constructor(private readonly deps: {
    bindings: HostWorkspaceBindings;
    identity: { hostId: string; profileId: string };
    port: Pick<RealHostEnginePort, "removeRetiredCheckout" | "reclaimStagedCheckouts">;
    /** A running host's turns and terminals in a native workspace. Without a running host nothing can use one. */
    inUse?: (nativeWorkspaceId: string) => boolean;
    /** Ends what agents left running there. */
    endCommands?: (nativeWorkspaceId: string) => Promise<void>;
  }) {}

  list() {
    return this.deps.bindings.inventory(this.deps.identity.hostId, this.deps.identity.profileId);
  }

  retire(workspaceId: string, generation: number): boolean {
    const { bindings, identity } = this.deps;
    const binding = bindings.known(workspaceId);
    return !!binding && binding.hostId === identity.hostId && binding.profileId === identity.profileId &&
      binding.generation === generation && bindings.retire(binding);
  }

  async remove(workspaceId: string, generation: number, options: WorkspaceRemovalOptions): Promise<WorkspaceRemovalOutcome> {
    const { bindings, identity, port } = this.deps;
    const binding = bindings.retired(workspaceId);
    if (!binding || binding.hostId !== identity.hostId || binding.profileId !== identity.profileId || binding.generation !== generation)
      return { state: "not-retired" };
    if (this.removing.has(workspaceId)) return { state: "busy" };
    this.removing.add(workspaceId);
    try {
      const earlier = bindings.removal(workspaceId);
      if (earlier?.state === "removed") return { state: "already-removed" };
      if (earlier && (earlier.deleteBranch !== options.deleteBranch || earlier.discardChanges !== options.discardChanges))
        return { state: "options-changed" };
      const inUse = () => this.deps.inUse?.(binding.nativeWorkspaceId) ?? false;
      if (inUse()) return { state: "busy" };
      try { await this.deps.endCommands?.(binding.nativeWorkspaceId); } catch { return { state: "busy" }; }
      let recorded = !!earlier, busy = false;
      const record = () => recorded ||= bindings.beginRemoval(binding, options);
      // Checked again just before anything on disk changes, in the same synchronous step that records the intent:
      // the workspace is retired, so no turn or terminal can start in it after this.
      const begin = () => {
        busy = inUse();
        return !busy && record();
      };
      const outcome = await port.removeRetiredCheckout(binding.nativeWorkspaceId, binding.repositoryId, options, begin);
      if (busy) return { state: "busy" };
      if (outcome.state === "absent") {
        // Only this command's own recorded intent explains a missing engine record.
        if (!earlier) return outcome;
        if (!await port.reclaimStagedCheckouts()) return { state: "incomplete" };
      } else if (outcome.state !== "removed") return outcome;
      if (!record() || !bindings.finishRemoval(workspaceId, outcome.state === "removed" ? outcome.branchRemoved : null)) throw new Error();
      return { state: "removed", branchRemoved: outcome.state === "removed" ? outcome.branchRemoved : null };
    } finally {
      this.removing.delete(workspaceId);
    }
  }
}
