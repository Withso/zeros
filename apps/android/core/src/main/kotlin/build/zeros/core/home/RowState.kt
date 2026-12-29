package build.zeros.core.home

import build.zeros.core.Workspace
import build.zeros.core.WorkspaceState
import build.zeros.core.known
import build.zeros.core.live.LiveState

/** What a row says about its workspace. */
public enum class RowState {
    MachineFailed,
    SetupFailed,
    NeedsInput,
    Working,
    Done,
    Asleep,
    Idle,
    Archived,
    ;

    /** It has a colored dot or the moving mark. The others say when the workspace was last active. */
    public val speaks: Boolean get() = this < Asleep

    internal companion object {
        /** Archived comes first, as on the Mac: such a workspace is put away, whatever its machine says. */
        fun of(
            workspace: Workspace,
            chats: Collection<LiveState>,
            status: AgentStatus,
        ): RowState =
            when {
                workspace.archivedAt != null -> Archived
                workspace.machineFailed -> MachineFailed
                workspace.setupFailed -> SetupFailed
                LiveState.Waiting in chats -> NeedsInput
                status == AgentStatus.Working -> Working
                status == AgentStatus.NeedsYou -> Done
                workspace.state.known == WorkspaceState.Stopped -> Asleep
                else -> Idle
            }
    }
}

internal val Workspace.machineFailed: Boolean get() = state.known == WorkspaceState.Failed

internal val Workspace.isRunning: Boolean get() = state.known == WorkspaceState.Running

internal val Workspace.setupFailed: Boolean
    get() = setup?.state == "failed" || repositories.orEmpty().any { it.setup?.state == "failed" }

/** Nothing runs on a machine that is stopped or about to be. */
internal val Workspace.isAtRest: Boolean
    get() = state.known == WorkspaceState.Stopped || state.known == WorkspaceState.Stopping
