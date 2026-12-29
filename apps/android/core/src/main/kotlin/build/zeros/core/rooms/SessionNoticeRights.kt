package build.zeros.core.rooms

import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAccess
import build.zeros.core.WorkspaceState
import build.zeros.core.known

/** What the person may do in a session of one workspace, from the workspace's document. The server has the last word. */
public data class SessionRights(
    val isArchived: Boolean,
    /** Someone else's agents work here, or nobody's any more. */
    val isViewOnly: Boolean,
    /** Sends messages and answers questions. Without it there is no field for a message. */
    val mayWrite: Boolean,
    val mayReadTools: Boolean,
    val mayStop: Boolean,
    /** Names, closes and reopens sessions, as on the Mac: only where they can write too. */
    val mayEditChats: Boolean,
    /** Wakes the workspace, or brings a failed one back. */
    val mayStart: Boolean,
    val mayArchive: Boolean,
    /** That starts it, so it takes the right to start and not the one to archive. */
    val mayUnarchive: Boolean,
) {
    public companion object {
        public fun of(
            workspace: Workspace,
            viewerId: String,
        ): SessionRights {
            val access = workspace.access(viewerId) as? WorkspaceAccess.Available
            val canExecute = access?.canExecute == true
            val canManage = access?.canManage == true
            val isArchived = workspace.archivedAt != null
            val state = workspace.state.known
            val isThere = state != WorkspaceState.Deleting && state != WorkspaceState.Deleted
            val isOpen = isThere && !isArchived
            val hasFailed = state == WorkspaceState.Failed
            return SessionRights(
                isArchived = isArchived,
                isViewOnly = !canExecute,
                // The server takes no message for a workspace that failed. One that can start again is started first.
                mayWrite = canExecute && isOpen && (!hasFailed || workspace.comesBack),
                mayReadTools = isOpen && access != null,
                mayStop = canExecute && isOpen,
                mayEditChats = workspace.chatEdits == 1 && canExecute && isOpen,
                mayStart =
                    canExecute && isOpen &&
                        (state == WorkspaceState.Stopped || (hasFailed && workspace.comesBack)),
                mayArchive = canManage && isOpen && state != WorkspaceState.Creating,
                mayUnarchive = canExecute && isArchived && isThere,
            )
        }
    }
}

/** It failed, and starting it tries again. */
internal val Workspace.comesBack: Boolean
    get() = state.known == WorkspaceState.Failed && (recoverable == true || errorCode in RETRIED)

/** After these the last saved state is kept, and a start restores it once more. */
internal val RETRIED: Set<String> =
    setOf(
        "checkpoint_restore_failed",
        "checkpoint_download_failed",
        "checkpoint_prerequisites_missing",
        "checkpoint_repository_missing",
        "execution_first_boot_failed",
    )
