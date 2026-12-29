package build.zeros.core.rooms

import build.zeros.core.Workspace
import build.zeros.core.WorkspacePullRequest
import build.zeros.core.WorkspaceState
import build.zeros.core.home.PullRequestState
import build.zeros.core.home.pullRequestMarks
import build.zeros.core.known
import java.time.Instant
import java.time.OffsetDateTime
import java.time.format.DateTimeParseException

/** What the computer of a workspace is at, in the words of the Mac. */
public enum class DetailsState {
    SettingUp,
    Awake,
    Starting,
    Asleep,
    Stopping,
    Failed,
    Archived,
    ;

    public companion object {
        /** Null for a workspace that is being deleted, and for a state that this version doesn't know. */
        public fun of(workspace: Workspace): DetailsState? =
            if (workspace.archivedAt != null) {
                Archived
            } else {
                when (workspace.state.known) {
                    WorkspaceState.Creating -> SettingUp
                    WorkspaceState.Running -> Awake
                    WorkspaceState.Starting -> Starting
                    WorkspaceState.Stopped -> Asleep
                    WorkspaceState.Stopping -> Stopping
                    WorkspaceState.Failed -> Failed
                    WorkspaceState.Deleting, WorkspaceState.Deleted, null -> null
                }
            }
    }
}

public data class DetailsPullRequest(
    val number: Int,
    val state: PullRequestState,
    val url: String?,
)

public data class DetailsRepository(
    /** `owner/name`. */
    val repository: String,
    /** Null until the computer reported it. */
    val branch: String?,
    val pullRequest: DetailsPullRequest?,
)

/** Why a workspace failed. */
public data class DetailsFailure(
    /** The server's word for it. A newer server can have more of them. */
    val code: String?,
    /** It can still run, so it only has to be started again, whatever the usual advice for [code] is. */
    val isRecoverable: Boolean,
    val isTeamWorkspace: Boolean = false,
) {
    internal companion object {
        fun of(workspace: Workspace): DetailsFailure {
            val canStart = workspace.recoverable == true || workspace.state.known == WorkspaceState.Stopped
            return DetailsFailure(
                code = workspace.errorCode,
                isRecoverable = canStart && workspace.errorCode !in RETRIED,
                // Shared execution carries canExecute even for a read-only viewer.
                isTeamWorkspace = workspace.canExecute != null && workspace.privateOwnerUserId == null,
            )
        }

        /** Why the last start of a workspace that sleeps or failed didn't work. Null where the server doesn't say. */
        fun ofStart(workspace: Workspace): DetailsFailure? {
            val state = workspace.state.known
            // An ordinary stop keeps an older code, and trouble with the connection from while it ran is no failed start.
            val isStart =
                state == WorkspaceState.Failed ||
                    (state == WorkspaceState.Stopped && workspace.errorCode != "live_connection_unavailable")
            return if (isStart && workspace.errorCode != null) of(workspace) else null
        }
    }
}

/** What the details of a workspace say. All of it stands in its document, so they open while it sleeps too. */
public data class Details(
    val name: String,
    /** The main one first. */
    val repositories: List<DetailsRepository>,
    val state: DetailsState?,
    /** Only with [DetailsState.Failed]. */
    val failure: DetailsFailure?,
    /** Null where the server doesn't say who made it. */
    val makerId: String?,
    val isMine: Boolean,
    val madeAt: Instant?,
    val setups: List<SetupRun>,
    val rights: SessionRights,
) {
    public companion object {
        public fun of(
            workspace: Workspace,
            viewerId: String,
        ): Details {
            val state = DetailsState.of(workspace)
            // Where nobody shares, only one person ever had it.
            val makerId = workspace.createdByUserId ?: workspace.creatorUserId.takeIf { workspace.following == null }
            return Details(
                name = workspace.title ?: workspace.name,
                repositories = repositories(workspace),
                state = state,
                failure = DetailsFailure.of(workspace).takeIf { state == DetailsState.Failed },
                makerId = makerId,
                isMine = makerId == viewerId,
                madeAt = instant(workspace.createdAt),
                setups = workspace.setupRepositories.mapNotNull { SetupRun.of(workspace, it) },
                rights = SessionRights.of(workspace, viewerId),
            )
        }

        private fun repositories(workspace: Workspace): List<DetailsRepository> {
            val several = workspace.repositories.orEmpty()
            if (several.isEmpty()) return listOf(repository(workspace, workspace.repository, workspace.github))
            return several.map { repository(workspace, it.repository, it.github, it.branch) }
        }

        private fun repository(
            workspace: Workspace,
            name: String,
            github: WorkspacePullRequest?,
            branch: String? = null,
        ): DetailsRepository {
            val isMain = name.equals(workspace.repository, ignoreCase = true)
            return DetailsRepository(
                repository = name,
                branch = (github?.branch ?: branch ?: workspace.branch.takeIf { isMain })?.takeUnless(String::isBlank),
                pullRequest = github?.let { pullRequest(workspace, it) },
            )
        }

        private fun pullRequest(
            workspace: Workspace,
            github: WorkspacePullRequest,
        ): DetailsPullRequest? {
            val number = github.number ?: return null
            // Home reads the states of all of them, so it is asked about a workspace with only this one.
            val mark = workspace.copy(repositories = null, github = github).pullRequestMarks.singleOrNull()
            return mark?.let { DetailsPullRequest(number, it.state, github.url) }
        }

        private fun instant(text: String): Instant? =
            try {
                OffsetDateTime.parse(text).toInstant()
            } catch (_: DateTimeParseException) {
                null
            }
    }
}
